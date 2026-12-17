# Tilil USSD for *658*3#

The designated callback is GET `https://app.mkash.co.ke/api/ussd/tilil`. Only the Main hostname accepts this route.
Tilil has routed the shared code here. Observed initial calls use USSDCODE=*658# and INPUT=3. The full-code form with an empty INPUT remains supported. Valid requests return HTTP 503 until configured.

## Gateway ingress

The production handler accepts only a loopback proxy connection with an exact X-Real-IP from the configured Tilil list. The labels tilil-1, tilil-2 and tilil-3 refer to 185.240.51.122, 185.240.51.50 and 197.248.122.31 respectively. Other sources receive 403 before session or account lookup. Keep the list in server/src/routes/tililUssd.ts in sync with Tilil.

On Main, match the callback with `location ~* ^/api/ussd/tilil/?$` and overwrite `X-Real-IP` with `$remote_addr`. Never derive it from client headers. Use `proxy_hide_header X-Mkash-Gateway` and include only `$upstream_http_x_mkash_gateway` alongside the existing redacted fields in the private log. Reject direct public access to the Node ports. Confirm a real dial logs an allowed label and HTTP 200 after deployment.

## Connection test

TILIL_USSD_CHECK_ONLY=true takes precedence over live configuration. This returns a test screen to allowed gateways and accepts 0 or 3*0 to finish. No account lookup or financial operation is performed. On Lightsail this flag is in /etc/systemd/system/mkash-lms.service.d/ussd-check.conf. The callback has a dedicated Nginx log at /var/log/nginx/mkash-ussd.log. Keep request targets, credentials and subscriber identifiers out of access and error logs. The source filter also applies to connection checks and isolated rehearsals. Production advances still require the dedicated bearer token.

Before enabling advances, verify the provider authentication contract and confirm the response framing with a handset. Disable the check flag, reload systemd and restart the service only after testing on isolated data.

[Gateway request guide](https://tilil-v3-docs.vercel.app/docs/ussd-api-guide)

## Before enabling advances

1. Obtain a redacted initial request, a reply, a confirmation, a retry and the required continue/end responses from Tilil. Confirm the exact shared code and network values, maximum characters, timeout and the format of subsequent inputs. The implementation expects SESSIONID, USSDCODE (URL encoded *658# or *658*3#), NETWORK, MSISDN and INPUT. The guide does not specify response framing or authentication.
2. Confirm that Tilil can supply a dedicated Authorization Bearer header and authenticate the caller number. If unsupported, agree a verified alternative and change the adapter first. Do not send an SMS key or secret in the URL.
3. Restrict ingress to the Main callback, suppress request targets and query strings in proxy, monitoring and error logs, and check redaction with synthetic identifiers. GET carries the caller number and national ID. Use HTTPS. Keep one serving process or implement shared session storage before scaling. Restarts expire active sessions.
4. Test on a provider test code against isolated payroll records with payout dispatch off. Verify duplicate input handling, identity failure, dates, fee disclosure, cancellation, confirmation, history and ledger ownership. Confirmed requests queue an outbound payment instruction. Do not test confirmation against production accounts.
5. Only after confirming the contract, configure the service through its secret environment. Set TILIL_USSD_TOKEN to a dedicated random secret of at least 32 characters. Set TILIL_USSD_INPUT to single for individual answers or cumulative for national ID followed by star-separated answers. TILIL_USSD_RESPONSE=plain selects text replies starting with CON or END and a space. Set TILIL_USSD_ENABLED=true last. Restart the service, verify the test code and arrange the live switch with Tilil. Roll back by restoring the provider route and disabling the flag, then review any queued requests before retrying.
