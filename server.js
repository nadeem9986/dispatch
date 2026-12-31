### What changed

`POST /api/delivery` clipped the phone and stored it, whatever it was. The driver page
builds its Call button from that value, so a delivery created with "call me" in the phone
field gave the driver a `tel:call me` link. The driver cannot call, and nothing said so
until they were at the address.

### The fix

A phone that was given must contain at least three digits, otherwise the request is
refused with 400. A delivery with no phone at all is still accepted, so a customer who
never gave a number is not blocked.

### Verification

`test/delivery-phone.test.js` starts the server on a scratch data file and posts three
deliveries: one with "call me" (expects 400), one with a real number (expects 200 and the
number stored as given), and one with no phone (expects 200). With the fix stashed the new
test fails with `expected 400, actual 200`; with the fix it passes and the suite is 10/10.
