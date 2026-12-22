# Booking Forms (appointment intake)

Tenant administrators can use **Booking Forms** in the dashboard or Services. Create a default form shared by every service, or select an individual service and publish an override. Save disabled to hide a form; Use default form to remove an override. Existing submitted answers are immutable snapshots, so later editing or removing a question cannot change the customer's original response. Copy a saved form to another service, or begin with a repair, consultation, or event preset.

The shared public booking widget renders published forms after name, email and phone. Supports short/long text, single- and multiple-choice, yes/no, numbers, dates and one photo field (up to 3 images, resized client-side; 2 MB/file and 3 MB total input enforced server-side). Staff can retrieve submissions under Clients → choose client → Booking history → Form & photos. Images are re-encoded as JPEG with metadata stripped, stored separately from public site assets, and served only by authenticated, tenant-scoped download endpoints. 100 MiB attachment storage per business, with no automatic purging. Deleting a booking cascades to its submission and photos. Do not collect card data, passwords, identity documents, or medical records; medical booking templates retain the existing restricted appointment-only policy.

Technical notes: the new migration runs through the existing Postgres boot migration. RLS is enabled on the intake tables (no public policies; the existing privileged application DB connection performs scoped queries). Form changes and booking creation use the same tenant row lock; exact schema versions are checked, required answers are validated server-side, and the booking, answers and files are saved in the same transaction. Client and customer APIs never return photo bytes or submissions outside the authenticated intake endpoints. Public services return only enabled questionnaire definitions. Existing phone-assisted bookings can defer the questionnaire (they do not currently have an intake editing UI). Photos are compressed; original full-resolution files are not retained. This is not a clinical-records or document-signing workflow.

## Acceptance checklist

- Publish a default form, then a service-specific override; verify another service still uses the default.
- Test all question types, required validation and a service switch on a phone.
- Select JPG/PNG/WebP photos, submit a test booking without payment, then inspect the client history and download an attachment.
- Try an invalid option, outdated version, malformed photo and unauthorized cross-tenant request; confirm rejection.
- Disable or update a form and confirm historic answers still display.
- Verify an existing service without a form still books normally, including payment.
