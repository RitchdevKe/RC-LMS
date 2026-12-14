# Tilil USSD for *658*3#

The designated callback is GET `https://app.mkash.co.ke/api/ussd/tilil`. Only the Main hostname accepts this route.
It returns HTTP 503 until deliberately configured. Keep the current provider route unchanged during preparation.

[Gateway request guide](https://tilil-v3-docs.vercel.app/docs/ussd-api-guide)

## Before routing a code

1. Obtain a redacted initial request, a reply, a confirmation, a retry and the required continue/end responses from Tilil. Confirm the exact shared code and network values, maximum characters, timeout and whether INPUT is empty on dial. The implementation expects SESSIONID, USSDCODE (URL encoded *658*3#), NETWORK, MSISDN and INPUT. The guide does not specify response framing or authentication.
2. Confirm that Tilil can supply a dedicated Authorization Bearer header and authenticate the caller number. If unsupported, agree a verified alternative and change the adapter first. Do not send an SMS key or secret in the URL.
3. Restrict ingress to the Main callback, suppress request targets and query strings in proxy, monitoring and error logs, and check redaction with synthetic identifiers. GET carries the caller number and national ID. Use HTTPS. Keep one serving process or implement shared session storage before scaling. Restarts expire active sessions.
4. Test on a provider test code against isolated payroll records with payout dispatch off. Verify duplicate input handling, identity failure, dates, fee disclosure, cancellation, confirmation, history and ledger ownership. Confirmed requests queue an outbound payment instruction. Do not test confirmation against production accounts.
5. Only after confirming the contract, configure the service through its secret environment. Set TILIL_USSD_TOKEN to a dedicated random secret of at least 32 characters. Set TILIL_USSD_INPUT to single for individual answers or cumulative for national ID followed by star-separated answers. TILIL_USSD_RESPONSE=plain selects text replies starting with CON or END and a space. Set TILIL_USSD_ENABLED=true last. Restart the service, verify the test code and arrange the live switch with Tilil. Roll back by restoring the provider route and disabling the flag, then review any queued requests before retrying.
