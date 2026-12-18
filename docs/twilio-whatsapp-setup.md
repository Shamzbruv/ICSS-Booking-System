# Twilio WhatsApp booking notifications

## Verify the production connection

1. In Twilio Console, open the account or subaccount that owns the registered WhatsApp sender. Confirm that the account is active and the sender is online.
2. In ICSS Bookings, open **Developer Platform → WhatsApp** as the platform owner. Enter that account’s live Account SID and Auth Token and the registered sender number, then choose **Save settings**. The console stores the token encrypted. A saved connection takes precedence over Railway environment variables.
3. Choose **Test saved connection** to check the account and sender without sending a message. Twilio error `20003` indicates an authorization failure. Check that the Account SID and Auth Token are current and come from the same live account that owns the sender.

## Publish the refreshed templates

Open **WhatsApp template previews and approval status** in ICSS Bookings to see the booking messages and their approval status. The template refresh uses the saved Twilio connection to submit `icss_*_v3` Utility templates for the platform’s existing sender. Each template becomes active after WhatsApp approves it for Utility messaging. The associated warning appears beside any template that needs attention.

To select a different approved template, enter its `HX…` Content SID in the corresponding **Approved template IDs** field and choose **Save template IDs**. ICSS Bookings checks changed SIDs for approval before saving them.

## Verify delivery

Turn on WhatsApp when the sender is ready. Use **Send a test to your own WhatsApp** with a consenting number and check **Delivery history** for `delivered` or `read`. A `queued` status means Twilio accepted the request. Check Twilio logs before retrying a request marked `unknown`.
