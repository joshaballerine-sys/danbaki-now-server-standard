// server.js - NOWPayments webhook + invoice creator + Solana SPL transfer
// Node.js (CommonJS). Tested on Node 18+.
const express = require('express');
const crypto = require('crypto');
const bodyParser = require('body-parser');
const fetch = require('node-fetch');
const bs58 = require('bs58');
const {
  Connection,
  Keypair,
  PublicKey,
  Transaction
} = require('@solana/web3.js');
const {
  getOrCreateAssociatedTokenAccount,
  createTransferInstruction
} = require('@solana/spl-token');

// --- Config (from env) ---
// REQUIRED:
// - NOW_API_KEY : your NOWPayments API key (for creating invoices)
// - NOW_IPN_SECRET : IPN secret you set in NOWPayments (for verifying webhooks)
// - PRIVATE_KEY : base58 or JSON array of secret key for the wallet that holds DNBK tokens (never put this in code)
// - TOKEN_MINT : mint address for DNBK (example: GF4zh...)
// OPTIONAL / recommended:
// - PRICE_PER_TOKEN_SOL (e.g. 0.0006)
// - TOKEN_DECIMALS (9)
// - BASE_URL (public URL of this server, e.g. https://your-app.railway.app)
// - RPC_ENDPOINT (defaults to mainnet-beta)
const NOW_API_KEY = process.env.NOW_API_KEY || '';
const NOW_IPN_SECRET = process.env.NOW_IPN_SECRET || '';
const PRIVATE_KEY = process.env.PRIVATE_KEY || '';
const TOKEN_MINT = process.env.TOKEN_MINT || '';
const TOKEN_DECIMALS = Number(process.env.TOKEN_DECIMALS || '9');
const PRICE_PER_TOKEN_SOL = Number(process.env.PRICE_PER_TOKEN_SOL || '0.0006');
const BASE_URL = process.env.BASE_URL || '';
const RPC_ENDPOINT = process.env.RPC_ENDPOINT || 'https://api.mainnet-beta.solana.com';

if (!NOW_API_KEY || !NOW_IPN_SECRET || !PRIVATE_KEY || !TOKEN_MINT) {
  console.error('Missing required env vars. Please set NOW_API_KEY, NOW_IPN_SECRET, PRIVATE_KEY, TOKEN_MINT');
  process.exit(1);
}

// --- Helpers ---
function loadKeypairFromEnv(priv) {
  // Accept JSON array "[12,34,...]" or base58 string
  try {
    if (priv.trim().startsWith('[')) {
      const arr = JSON.parse(priv);
      return Keypair.fromSecretKey(Uint8Array.from(arr));
    }
    // base58
    const secret = bs58.decode(priv);
    return Keypair.fromSecretKey(secret);
  } catch (e) {
    console.error('Failed to parse PRIVATE_KEY from env:', e);
    throw e;
  }
}

const payerKeypair = loadKeypairFromEnv(PRIVATE_KEY);
const connection = new Connection(RPC_ENDPOINT, 'confirmed');
const mintPubkey = new PublicKey(TOKEN_MINT);

// verify NOWPayments signature (HMAC SHA512)
function verifyNowpaymentsSignature(rawBody, signatureHeader) {
  if (!NOW_IPN_SECRET) return false;
  const hmac = crypto.createHmac('sha512', NOW_IPN_SECRET);
  hmac.update(rawBody);
  const expected = hmac.digest('hex');
  if (!signatureHeader) return false;
  // some installations use header 'x-nowpayments-signature' or 'x-nowpayments-sig'
  const received = signatureHeader.trim();
  return expected === received;
}

// send SPL token to buyer (creates ATA if needed)
async function sendTokenToBuyer(buyerAddress, amountTokens) {
  const buyerPubkey = new PublicKey(buyerAddress);

  // payer's ATA (token account for mint owned by payer)
  const payerAta = await getOrCreateAssociatedTokenAccount(
    connection,
    payerKeypair, // payer to pay for creation if needed
    mintPubkey,
    payerKeypair.publicKey
  );

  // buyer's ATA
  const buyerAta = await getOrCreateAssociatedTokenAccount(
    connection,
    payerKeypair,
    mintPubkey,
    buyerPubkey
  );

  // convert tokens -> smallest unit
  const multiplier = BigInt(Math.pow(10, TOKEN_DECIMALS));
  const amountSmall = BigInt(Math.round(amountTokens * Math.pow(10, TOKEN_DECIMALS)));

  const transferIx = createTransferInstruction(
    payerAta.address,
    buyerAta.address,
    payerKeypair.publicKey,
    Number(amountSmall) // note: spl-token uses u64; if amount fits in Number it's ok for typical presales
  );

  const tx = new Transaction().add(transferIx);
  const sig = await connection.sendTransaction(tx, [payerKeypair], { skipPreflight: false, preflightCommitment: 'confirmed' });
  await connection.confirmTransaction(sig, 'confirmed');
  return sig;
}

// --- Express app ---
const app = express();
// capture raw body for signature verification
app.use(bodyParser.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

// Create invoice endpoint (called from frontend)
// POST /create-invoice
// body: { tokens: number, buyer: string, pay_currency?: string }
// returns: { invoice_url, invoice_id, pay_amount, pay_currency }
app.post('/create-invoice', async (req, res) => {
  try {
    const { tokens, buyer, pay_currency } = req.body;
    if (!tokens || !buyer) return res.status(400).json({ error: 'tokens and buyer required' });

    const totalSol = Number(tokens) * PRICE_PER_TOKEN_SOL;
    const orderId = 'DNBK-' + Date.now();

    // nowpayments invoice payload
    const payload = {
      price_amount: totalSol,
      price_currency: 'SOL',
      pay_currency: pay_currency || 'SOL',
      order_id: orderId,
      ipn_callback_url: (BASE_URL ? (BASE_URL + '/nowpayments-webhook') : ''),
      metadata: {
        buyer: buyer,
        tokens: String(tokens)
      }
    };

    const resp = await fetch('https://api.nowpayments.io/v1/invoice', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': NOW_API_KEY
      },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    if (!resp.ok) {
      console.error('NOWPayments create invoice error', data);
      return res.status(500).json({ error: 'Failed to create invoice', detail: data });
    }

    return res.json({ invoice: data });
  } catch (err) {
    console.error('create-invoice error', err);
    return res.status(500).json({ error: 'server error' });
  }
});

// Webhook for NOWPayments IPN
app.post('/nowpayments-webhook', async (req, res) => {
  try {
    const signatureHeader = req.get('x-nowpayments-sig') || req.get('x-nowpayments-signature') || req.get('x-nowpayments-sign');
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body));
    if (!verifyNowpaymentsSignature(rawBody, signatureHeader)) {
      console.warn('Invalid NOWPayments signature');
      return res.status(403).send('Invalid signature');
    }

    const payload = req.body;
    console.log('NOWPayments webhook payload:', payload);

    // check final status (depends on NOWPayments fields)
    const status = payload.payment_status || payload.status;
    if (!(status === 'finished' || status === 'confirmed' || status === 'successful')) {
      console.log('Payment not final:', status);
      return res.status(200).send('ignored');
    }

    // extract buyer and tokens from metadata
    const buyer = payload.metadata?.buyer;
    const tokens = payload.metadata?.tokens || payload.tokens || null;
    if (!buyer || !tokens) {
      console.error('missing buyer or tokens in metadata', payload.metadata);
      return res.status(400).send('missing buyer/tokens');
    }

    const tokensNum = Number(tokens);
    // send SPL token
    const txSig = await sendTokenToBuyer(buyer, tokensNum);
    console.log('Sent token tx:', txSig);

    // respond ok
    return res.status(200).send('OK');
  } catch (err) {
    console.error('Webhook handler error', err);
    return res.status(500).send('server error');
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('Server listening on port', PORT);
});
