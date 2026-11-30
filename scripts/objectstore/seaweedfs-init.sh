#!/bin/sh
# #5167: one-shot init for the local dev and QA object store (SeaweedFS). Runs in the SeaweedFS image itself, whose
# curl signs SigV4 (--aws-sigv4), so no second image (the MinIO setup needed `mc`). Creates the bucket and applies the
# portal origin's CORS rule. Idempotent: a bucket that already exists is fine, and the CORS rule is replaced.
# Fails loudly: unlike the old `mc cors set ... || true`, a CORS rule that did not apply stops the init, because a
# browser upload would otherwise fail later with an opaque CORS error. #5499 adds three more checks: S3_CORS_ORIGIN must
# look like http(s)://host[:port] (checked before anything is sent, so a typo is named and not met as a CORS error), the
# bucket must answer a signed HEAD with 200 whatever the create returned, and an anonymous GET of it must be refused with
# 403, so a private bucket is asserted at `up` time and not only in the gated real-store test.
# Env: S3_URL, S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET, S3_CORS_ORIGIN (dev-only values; see the compose files).
set -eu
sig='aws:amz:us-east-1:s3'
auth="$S3_ACCESS_KEY:$S3_SECRET_KEY"

# #5499 (F6): an origin is a scheme, a host (a name, an IPv4 address or a bracketed IPv6 address) and an optional port:
# no path, no wildcard, no trailing slash. Anything else is refused here, naming the value.
printf '%s' "$S3_CORS_ORIGIN" | grep -Eq '^https?://([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?$' || {
  echo "S3_CORS_ORIGIN is not http(s)://host[:port]: '$S3_CORS_ORIGIN'" >&2; exit 1
}

code=$(curl -sS -o /tmp/s3-init.out -w '%{http_code}' --aws-sigv4 "$sig" --user "$auth" -X PUT "$S3_URL/$S3_BUCKET")
case "$code" in
  200|409) echo "bucket $S3_BUCKET: ready (HTTP $code)" ;;
  *) echo "bucket $S3_BUCKET: create failed (HTTP $code)" >&2; cat /tmp/s3-init.out >&2; exit 1 ;;
esac

# #5499 (F8): whatever the create answered (200 on a fresh bucket, 409 on an existing one), the bucket must now be usable
# with the credentials above, and private.
code=$(curl -sS -o /dev/null -w '%{http_code}' --aws-sigv4 "$sig" --user "$auth" --head "$S3_URL/$S3_BUCKET")
[ "$code" = 200 ] || { echo "bucket $S3_BUCKET: signed HEAD answered HTTP $code, expected 200" >&2; exit 1; }
code=$(curl -sS -o /dev/null -w '%{http_code}' "$S3_URL/$S3_BUCKET")
[ "$code" = 403 ] || { echo "bucket $S3_BUCKET: anonymous GET answered HTTP $code, expected 403 (the bucket must be private)" >&2; exit 1; }
echo "bucket $S3_BUCKET: usable with the dev credentials, private to anonymous readers"

cors="<CORSConfiguration><CORSRule><AllowedOrigin>$S3_CORS_ORIGIN</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>"
code=$(curl -sS -o /tmp/s3-init.out -w '%{http_code}' --aws-sigv4 "$sig" --user "$auth" -X PUT \
  -H 'Content-Type: application/xml' --data-binary "$cors" "$S3_URL/$S3_BUCKET?cors")
[ "$code" = 200 ] || { echo "bucket $S3_BUCKET: CORS failed (HTTP $code)" >&2; cat /tmp/s3-init.out >&2; exit 1; }
echo "bucket $S3_BUCKET: CORS allows $S3_CORS_ORIGIN"
