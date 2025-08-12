# Danbaki NOWPayments + Solana auto-distributor

## Overview
This server provides two endpoints:
- `POST /create-invoice` — create invoice on NOWPayments for given tokens and buyer address (frontend calls this).
- `POST /nowpayments-webhook` — NOWPayments IPN webhook; verifies signature and sends SPL tokens on final payment.

**Security:** Keep PRIVATE_KEY and NOW_IPN_SECRET and NOW_API_KEY in your host's secrets (Railway/Render/Heroku config vars). Do NOT commit them to repo.

## Env vars (required)
- NOW_API_KEY=your_nowpayments_api_key
- NOW_IPN_SECRET=your_nowpayments_ipn_secret (set in NOWPayments dashboard)
- PRIVATE_KEY=base58_or_JSON_array_of_secret_key (the wallet that holds DNBK tokens)
- TOKEN_MINT=GF4zhTZHTb9hvcsmMw5Fn6k5yyAGZEozhoPyVrY7VDxH
- TOKEN_DECIMALS=9
- PRICE_PER_TOKEN_SOL=0.0006
- BASE_URL=https://your-deploy-domain   # recommended so invoice ipn_callback_url is set automatically
- RPC_ENDPOINT=https://api.mainnet-beta.solana.com

## Deploy (Railway / Render / VPS)
1. Create a new project on Railway/Render and connect your GitHub repo.
2. Add the env vars in project settings (PRIVATE_KEY, NOW_API_KEY, NOW_IPN_SECRET, TOKEN_MINT, ...).
3. Deploy. Get the public URL (e.g. https://your-app.up.railway.app).
4. In NOWPayments dashboard, set IPN callback URL to `https://your-app.up.railway.app/nowpayments-webhook` and set the IPN secret to the same value you put into NOW_IPN_SECRET.
5. Update your frontend to call `POST https://your-app.up.railway.app/create-invoice` with JSON `{ tokens, buyer, pay_currency }` (buyer = buyer Solana address), then redirect user to `invoice.invoice_url` returned by NowPayments response.

## Notes
- Test carefully. Consider creating a small test on devnet first.
- The server expects `metadata.buyer` and `metadata.tokens` to be set in the invoice so webhook knows where to send tokens.
- Keep PRIVATE_KEY secure and limited funds if you're testing.
