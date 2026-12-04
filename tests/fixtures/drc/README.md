# SAP DRC fixtures

## anon-push-*.xml (anonymized copies of production pushes)

Made from six production pushes (`DcpPushService` bodies) of one test invoice. The copies were
produced with a substitution list: every company name, TRN, TIN, endpoint ID, invoice number, email
and message identifier of the original was replaced with a fictional value (`DEMO-INV-*`,
`0235:1000000001`, `0235:1000000011`, `support@example.test`, and so on). The original files are not
in this repository.

- `anon-push-34-buyer-mls.xml`, `anon-push-39-buyer-mls.xml` buyer access point MLS (AP)
- `anon-push-35-fta-mls.xml`, `anon-push-38-fta-mls-rejected.xml` FTA MLS (RE, two rules)

Authority identifiers (`000773` the FTA, `000237-MLS.EU10` the buyer's access point) are public
network identifiers and were kept.

## anon-push-36-delivery-receipt.xml, anon-push-37-tdd-receipt.xml

Reconstructed, not copied: the AS4 receipt header only (the `From` hop C3 or C5, message IDs and the
DRC ticket). The signatures, certificates and the signed payload were removed, because the signed
payload contains the invoice's party data.

## golden-pint-ae-*.xml

Written by the PINT AE builder from a fictional invoice (`tests/helpers/drc.ts`). The golden test
fails when the builder's output changes, so a change to the XML is a deliberate, reviewed change.
