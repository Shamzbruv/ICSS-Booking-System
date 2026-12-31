/**
 * Bookings Routes — /api/v1/bookings
 * Create, view, cancel bookings. Multi-tenant scoped.
 */

const express = require('express');
const { themeKeyForName } = require('../../services/siteConfig');
const { getCustomSite, QUOTE_PRICING_NOTE } = require('../../services/customSites');
const router  = express.Router();
const { formForService, validateAnswers, saveSubmission } = require('../../services/bookingIntake');
const { query, transaction }    = require('../../db/connection');
const { authenticate, requireRole, requireTenantOwnership } = require('../../middleware/auth');
const { enforceBookingLimit }   = require('../../services/subscription');
const { sendBookingCancellationEmail, sendBookingPendingReviewEmail } = require('../../services/email');
const { enrollFollowup } = require('../../services/serviceFollowups');
const { saveBookingReviewEmail, dispatchEmailOutbox } = require('../../services/emailOutbox');
const { sendBookingConfirmationNotifications } = require('../../services/bookingNotifications');
const calendarSync              = require('../../services/calendarSync');
const { normalizeDepositConfig, calculateAmountDue } = require('../../services/paymentRules');
const { convertForPayPal, getJmdPerUsdRate } = require('../../services/currencyConversion');
const { quoteServicePrice, convertMoney, formatMoney } = require('../../services/partyPricing');
const { getGateway, isLinkGateway, isReceiptGateway, isOnSiteGateway, isGatewayEnabled, buildCheckoutUrl, readGatewaySettings, receiptCurrency, checkoutMethodsFor } = require('../../services/paymentGateways');
const { ACTIVE_BOOKING_STATUSES_SQL, serviceOverlapsBlockedSlot, timeTextToMinutes } = require('../../services/bookingAvailabilityRules');

const { ensureBookingInvoice } = require('../../services/bookingInvoices');
const { notifyNewBooking, notifyBookingStatusChange, notifyReschedule } = require('../../services/notifications');
const { RESCHEDULABLE_STATUSES, normalizePolicy, normalizeReason, STAFF_REASONS, CLIENT_REASONS } = require('../../services/bookingReschedule');
const { sendBookingRescheduledEmail, sendRescheduleDeclinedEmail } = require('../../services/email');
const { WHATSAPP_TERMS_VERSION, bookingWhatsAppStatus } = require('../../services/whatsappPreferences');

const MAX_BOOKINGS_PER_DAY = 14;
// Bump when /terms or the booking-consent wording changes materially.
const BOOKING_TERMS_VERSION = '2026-10-20';
const MAX_DAYS_AHEAD       = 30;
const MIN_BUFFER_MINS      = 15;

function formatDateOnlyValue(value) {
    if (!value) return value;

    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        const year = value.getUTCFullYear();
        const month = String(value.getUTCMonth() + 1).padStart(2, '0');
        const day = String(value.getUTCDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    const match = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    return match ? `${match[1]}-${match[2]}-${match[3]}` : String(value);
}

function formatTimeOnlyValue(value) {
    if (!value) return value;
    return String(value).trim().slice(0, 8);
}

function serializeBooking(booking) {
    if (!booking) return booking;
    return {
        ...booking,
        booking_date: formatDateOnlyValue(booking.booking_date),
        booking_time: formatTimeOnlyValue(booking.booking_time)
    };
}

function getTzTimeStr(tz = 'America/Jamaica', addMinutes = 0, addDays = 0) {
    const now = new Date();
    if (addMinutes) now.setMinutes(now.getMinutes() + addMinutes);
    if (addDays)    now.setDate(now.getDate() + addDays);
    const str = now.toLocaleString('en-US', { timeZone: tz });
    const d   = new Date(str);
    const yyyy = d.getFullYear();
    const mm   = String(d.getMonth() + 1).padStart(2, '0');
    const dd   = String(d.getDate()).padStart(2, '0');
    const hh   = String(d.getHours()).padStart(2, '0');
    const min  = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

function getDefaultBusinessHours() {
    return {
        monday:    { open: '09:00', close: '19:00', active: true },
        tuesday:   { open: '09:00', close: '19:00', active: true },
        wednesday: { open: '09:00', close: '19:00', active: true },
        thursday:  { open: '09:00', close: '19:00', active: true },
        friday:    { open: '09:00', close: '19:00', active: true },
        saturday:  { open: '09:00', close: '19:00', active: true },
        sunday:    { open: '10:00', close: '16:00', active: false }
    };
}

function getDaySchedule(businessHours, requestedDateStr) {
    const d = new Date(`${requestedDateStr}T12:00:00Z`);
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const dayName = days[d.getUTCDay()];

    let hours = businessHours;
    try {
        hours = typeof businessHours === 'string' ? JSON.parse(businessHours) : businessHours;
    } catch (e) {
        hours = null;
    }

    const resolvedHours = hours || getDefaultBusinessHours();
    const dayHours = resolvedHours[dayName] || { active: false, open: '09:00', close: '17:00' };
    const is24Hours = Boolean(dayHours.is24Hours);
    const [openHour, openMinute] = (dayHours.open || '09:00').split(':').map(Number);
    const [closeHour, closeMinute] = (dayHours.close || '17:00').split(':').map(Number);

    return {
        dayName,
        active: Boolean(dayHours.active),
        startMins: is24Hours ? 0 : ((openHour * 60) + openMinute),
        endMins: is24Hours ? (24 * 60) : ((closeHour * 60) + closeMinute)
    };
}

async function validateTenantAvailability(client, tenant, date, time, totalServiceMins, allowAfterHoursRequest = false) {
    const schedule = getDaySchedule(tenant.business_hours, date);
    const [hour, minute] = time.split(':').map(Number);
    const slotStartMins = (hour * 60) + minute;
    const slotEndMins = slotStartMins + totalServiceMins;
    const outsideHours = !schedule.active || slotStartMins < schedule.startMins || slotEndMins > schedule.endMins;

    if (outsideHours && !allowAfterHoursRequest) {
        const err = new Error('This time falls outside the business schedule for the selected date.');
        err.status = 400;
        throw err;
    }

    const blocksResult = await client.query(
        `SELECT block_type, block_time::TEXT AS block_time, reason
         FROM unavailable_slots
         WHERE tenant_id = $1 AND block_date = $2`,
        [tenant.id, date]
    );

    const dayBlock = blocksResult.rows.find((block) => block.block_type === 'day');
    if (dayBlock) {
        const err = new Error(dayBlock.reason || 'This date is unavailable.');
        err.status = 400;
        throw err;
    }

    const slotBlock = blocksResult.rows.find((block) => {
        if (block.block_type !== 'slot') return false;
        const blockStartMins = timeTextToMinutes(block.block_time);
        return blockStartMins !== null && serviceOverlapsBlockedSlot(slotStartMins, totalServiceMins, blockStartMins);
    });
    if (slotBlock) {
        const err = new Error(slotBlock.reason || 'This time slot is unavailable.');
        err.status = 400;
        throw err;
    }
    return { outsideHours };
}

// The amount a gateway charges when its currency differs from the service's. `shown` is added to
// the booking response so the customer sees both figures.
function chargeIn(amount, serviceCurrency, gatewayCurrency) {
    if (serviceCurrency === gatewayCurrency) return { amount, currency: serviceCurrency, shown: {} };
    const rate = getJmdPerUsdRate();
    const converted = convertMoney(amount, serviceCurrency, gatewayCurrency, rate);
    return {
        amount: converted, currency: gatewayCurrency,
        shown: { chargeAmount: converted, chargeCurrency: gatewayCurrency, jmdPerUsd: rate,
                 chargeNote: `${formatMoney(amount, serviceCurrency)} is charged as ${formatMoney(converted, gatewayCurrency)} (J$${rate} = US$1).` }
    };
}

// POST /api/v1/bookings — Create a new booking
async function createBooking(req, res) {
    const { name, email, phone, date, time, notes, region, service_id, receipt_image, after_hours_request, whatsapp_opt_in, whatsapp_terms_version, terms_accepted } = req.body;
    const assisted = req.assistedBooking === true;
    const tenant = req.tenant;
    const tenantId = tenant.id;
    const timezone = tenant.branding?.timezone || 'America/Jamaica';

    if (!name || (!assisted && !email) || !phone || !date || !time || !service_id) {
        return res.status(400).json({ error: 'name, email, phone, date, time, and service_id are required.' });
    }

    if (![name, phone, date, time, service_id].every(value => typeof value === 'string') || (email != null && typeof email !== 'string') || (notes != null && typeof notes !== 'string')) return res.status(400).json({ error: 'Booking details must be text values.' });
    if (!name.trim() || phone.replace(/\D/g, '').length < 7 || phone.length > 40 || String(email || '').length > 254) return res.status(400).json({ error: 'Check the customer name, phone and email.' });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(service_id)) return res.status(400).json({ error: 'Choose a valid service.' });
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!assisted && !normalizedEmail) return res.status(400).json({ error: 'Customer email is required.' });
    if (normalizedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) return res.status(400).json({ error: 'Enter a valid customer email address.' });
    if (assisted && !['normal', 'in_person'].includes(req.body.payment_handling || 'normal')) return res.status(400).json({ error: 'Choose normal payment rules or offline collection.' });
    if (assisted && req.body.verbal_consent !== true) return res.status(400).json({ error: 'Confirm that the caller agreed to the booking terms and cancellation policy.' });
    if (terms_accepted !== true) {
        return res.status(400).json({ error: 'Please accept the ICSS Bookings Terms & Conditions and the booking policy to continue.' });
    }
    if (whatsapp_opt_in === true && whatsapp_terms_version !== WHATSAPP_TERMS_VERSION) {
        return res.status(400).json({ error: 'Refresh this page and review the current WhatsApp Messaging Terms before opting in.' });
    }

    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

    if (!dateRegex.test(date)) return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD.' });
    if (!Number.isFinite(Date.parse(`${date}T12:00:00Z`)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date) return res.status(400).json({ error: 'Choose a valid calendar date.' });
    if (!timeRegex.test(time)) return res.status(400).json({ error: 'Invalid time format. Use HH:MM (24h).' });

    const todayStr   = getTzTimeStr(timezone).split('T')[0];
    const maxDateStr = getTzTimeStr(timezone, 0, MAX_DAYS_AHEAD).split('T')[0];
    const bufferedNow = getTzTimeStr(timezone, MIN_BUFFER_MINS);

    if (date < todayStr)    return res.status(400).json({ error: 'Booking date cannot be in the past.' });
    if (date > maxDateStr)  return res.status(400).json({ error: 'Cannot book more than 30 days in advance.' });
    if (`${date}T${time}` < bufferedNow) {
        return res.status(400).json({ error: 'This time slot has already passed or is too soon. Please choose another time.' });
    }

    try {
        const result = await transaction(async (client) => {
            // Lock the tenant so availability and template checks use the current booking settings.
            await client.query(`SELECT id FROM tenants WHERE id = $1 FOR UPDATE`, [tenantId]);

            const sanitizedNotes = notes ? notes.substring(0, 500).replace(/[<>&"']/g, '') : null;
            if (!assisted && sanitizedNotes?.trim()) {
                const { rows: [activeTheme] } = await client.query(
                    `SELECT th.name FROM tenants t JOIN themes th ON th.id = t.theme_id WHERE t.id = $1`, [tenantId]);
                if (themeKeyForName(activeTheme?.name) === 'health') {
                    throw Object.assign(new Error('Online medical bookings accept appointment details only. Clear the notes or refresh this page. Contact the practice directly for medical concerns.'), { status: 400 });
                }
            }

            // 1. Fetch Service Details
            const svcRes = await client.query(`SELECT * FROM services WHERE id = $1 AND tenant_id = $2`, [service_id, tenantId]);
            if (svcRes.rows.length === 0 || svcRes.rows[0].active === false) {
                const err = new Error('Service not found.'); err.status = 404; throw err;
            }
            const listedService = normalizeDepositConfig(svcRes.rows[0]);
            // The price is always worked out here: by the number of people when the service is
            // priced that way, otherwise the listed price. Deposits and checkout use this total.
            const quote = quoteServicePrice(listedService, req.body.party_size);
            const service = { ...listedService, price: quote.total, currency: quote.currency };

            // The current published questionnaire is authoritative; old pages cannot bypass required questions.
            const intakeForm = await formForService(client.query.bind(client), tenantId, service_id);
            let validatedIntake = null;
            if (intakeForm || req.body.intake != null) {
                const { rows: [theme] } = await client.query(
                    'SELECT th.name FROM tenants t JOIN themes th ON th.id=t.theme_id WHERE t.id=$1', [tenantId]);
                const restricted = themeKeyForName(theme?.name) === 'health';
                validatedIntake = validateAnswers(restricted ? null : intakeForm, req.body.intake, assisted);
            }

            // 2. Determine Payment Mode & Timeouts
            const paymentRequirement = service.payment_requirement_type || 'none';
            let paymentMode = service.payment_mode;
            if (!paymentMode || paymentMode === 'tenant_default') {
                paymentMode = tenant.default_payment_mode || 'none';
            }
            // The customer may pick any method the business offers for this service.
            const offeredMethods = checkoutMethodsFor(tenant, service);
            const pickedMethod = req.body.payment_method;
            if (offeredMethods.length && pickedMethod !== undefined && pickedMethod !== null && pickedMethod !== '' && !(assisted && req.body.payment_handling === 'in_person')) {
                if (!offeredMethods.includes(pickedMethod)) {
                    const err = new Error('That payment method is not available for this service. Please choose another.'); err.status = 400; throw err;
                }
                paymentMode = pickedMethod;
            } else if (offeredMethods.length && !offeredMethods.includes(paymentMode)) {
                paymentMode = offeredMethods[0];
            }
            
            const quoteRequest = !assisted && paymentRequirement === 'none' && getCustomSite(tenant.custom_site_key)?.bookingMode === 'quote';
            let status = quoteRequest ? 'pending_quote_confirmation' : 'confirmed';
            let expiresAt = null;

            const amountDue = calculateAmountDue(service);
            const paymentRequested = amountDue > 0;
            const afterHoursRequested = after_hours_request === true;

            if (afterHoursRequested && !tenant.after_hours_requests_enabled) {
                const err = new Error('After-hours requests are not enabled for this business.'); err.status = 400; throw err;
            }

            if (paymentRequested && assisted && req.body.payment_handling === 'in_person') {
                paymentMode = 'in_person';
                status = 'pending_payment';
            } else if (paymentRequested && paymentMode === 'paypal' && tenant.paypal_payments_enabled && tenant.paypal_payment_link) {
                status = 'pending_payment';
                expiresAt = null;
            } else if (paymentRequested && paymentMode === 'manual' && tenant.manual_payment_enabled) {
                if (!receipt_image) {
                    const err = new Error('A payment receipt screenshot is required for bank transfers.'); err.status = 400; throw err;
                }
                status = 'pending_manual_confirmation';
                expiresAt = null;
            } else if (paymentRequested && isLinkGateway(paymentMode) && isGatewayEnabled(tenant, paymentMode)) {
                // Hosted checkout (Fygaro, EasyPay, FAC/PowerTranz). Tenant verifies the payment.
                status = 'pending_payment';
                expiresAt = null;
            } else if (paymentRequested && isReceiptGateway(paymentMode) && isGatewayEnabled(tenant, paymentMode)) {
                // Wallet payments (Lynk): customer pays the tenant's handle and uploads proof.
                if (!receipt_image) {
                    const err = new Error(`A ${getGateway(paymentMode).label} payment screenshot is required.`); err.status = 400; throw err;
                }
                status = 'pending_manual_confirmation';
                expiresAt = null;
            } else if (paymentRequested && isOnSiteGateway(paymentMode) && isGatewayEnabled(tenant, paymentMode)) {
                // Paid in person at the appointment: confirmed now, payment stays due until it is collected.
                status = 'confirmed';
                expiresAt = null;
            } else if (paymentRequested) {
                const err = new Error('This service requires payment before booking, but the configured payment method is unavailable.'); err.status = 400; throw err;
            } else {
                paymentMode = 'none';
            }

            // An after-hours request still has to satisfy the service's payment
            // rules. Keep the resolved payment mode/receipt, while using the
            // after-hours status so the tenant must approve the requested time.
            if (afterHoursRequested) {
                status = 'pending_after_hours_confirmation';
            }

            // 3. Validate selected date and time against the tenant's published schedule
            const duration = (Number(service.duration_minutes) || 30) + (Number(service.buffer_time_minutes) || 0);
            const availabilityResult = await validateTenantAvailability(client, tenant, date, time, duration, afterHoursRequested);
            if (afterHoursRequested && !availabilityResult.outsideHours) {
                const err = new Error('This time is within normal business hours. Please select it from the available schedule.'); err.status = 400; throw err;
            }

            const [year,month,day] = date.split('-').map(Number);
            const [hour,minute] = time.split(':').map(Number);
            const startTimeQuery = await client.query(
                `SELECT make_timestamptz($1,$2,$3,$4,$5,0,$6) AS st,
                        make_timestamptz($1,$2,$3,$4,$5,0,$6) + ($7 * interval '1 minute') AS et`,
                [year,month,day,hour,minute,timezone,duration]
            );
            const startTime = startTimeQuery.rows[0].st;
            const endTime = startTimeQuery.rows[0].et;

            // 4. Check for overlapping bookings at the DB level
            const overlapCheck = await client.query(
                `SELECT id FROM bookings 
                 WHERE tenant_id = $1 
                 AND status IN (${ACTIVE_BOOKING_STATUSES_SQL})
                 AND start_time < $3 AND end_time > $2`,
                [tenantId, startTime, endTime]
            );

            if (overlapCheck.rows.length > 0) {
                const err = new Error('This time slot is no longer available. Please choose another.'); err.status = 409; throw err;
            }

            const dailyCount = await client.query(`SELECT COUNT(*) AS count FROM bookings WHERE tenant_id=$1 AND booking_date=$2 AND status IN (${ACTIVE_BOOKING_STATUSES_SQL})`, [tenantId, date]);
            if (Number(dailyCount.rows[0].count) >= MAX_BOOKINGS_PER_DAY) {
                const err = new Error('This date is fully booked. Please choose another day.'); err.status = 409; throw err;
            }

            // 5. Insert Booking
            const whatsappStatus = await bookingWhatsAppStatus(tenantId, phone, whatsapp_opt_in, client.query.bind(client));
            const acceptedWhatsAppVersion = whatsapp_opt_in === true ? WHATSAPP_TERMS_VERSION : null;
            const bookingRes = await client.query(
                `INSERT INTO bookings (tenant_id, service_id, name, email, phone, booking_date, booking_time, start_time, end_time, notes, region, status, payment_mode, expires_at, is_after_hours_request, after_hours_fee, service_price, service_currency, whatsapp_opt_in, whatsapp_status, terms_accepted_at, terms_version, booking_source, created_by_user_id, terms_acceptance_method, whatsapp_terms_accepted_at, whatsapp_terms_version, party_size, pricing_note)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NOW(), $21, $22, $23, $24, CASE WHEN $25::text IS NOT NULL THEN NOW() END, $25, $26, $27)
                 RETURNING *`,
                [tenantId, service_id, name, normalizedEmail, phone, date, time, startTime, endTime, sanitizedNotes, String(region || 'Jamaica').slice(0, 100), status, paymentMode, expiresAt, afterHoursRequested, afterHoursRequested ? convertMoney(Number(tenant.after_hours_fee || 0), tenant.after_hours_fee_currency === 'USD' ? 'USD' : 'JMD', quote.currency, getJmdPerUsdRate()) : 0, quote.total, quote.currency, whatsappStatus === 'pending', whatsappStatus, BOOKING_TERMS_VERSION, assisted ? 'phone' : 'online', assisted ? req.user.id : null, assisted ? 'verbal' : 'online', acceptedWhatsAppVersion, quote.partySize, status === 'pending_quote_confirmation' ? QUOTE_PRICING_NOTE : quote.note]
            );
            const booking = bookingRes.rows[0];
            await saveSubmission(client, tenantId, booking.id, validatedIntake);
            if (assisted) await client.query(
                `INSERT INTO audit_log (tenant_id,user_id,actor_user_id,action,entity,entity_id,metadata) VALUES ($1,$2,$2,'assisted_booking_created','booking',$3,$4)`,
                [tenantId, req.user.id, booking.id, JSON.stringify({ source: 'phone', verbalConsent: true, paymentHandling: req.body.payment_handling || 'normal' })]
            );

            let checkoutUrl = null;
            let paypalConversion = null;
            let bankInstructions = null;
            let paymentGateway = null;

            // 6. Handle Payment Records
            if (paymentMode !== 'none' && amountDue > 0) {
                const paymentRes = await client.query(
                    `INSERT INTO booking_payments (booking_id, tenant_id, provider, payment_type, amount_due, currency, status, gateway_response)
                     VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7) RETURNING *`,
                    [booking.id, tenantId, paymentMode, paymentRequirement, amountDue, service.currency || 'JMD', isReceiptGateway(paymentMode) ? JSON.stringify({ receipt_image }) : null]
                );
                const payment = paymentRes.rows[0];

                if (paymentMode === 'paypal') {
                    const currency = String(service.currency || 'JMD').toUpperCase();
                    paypalConversion = convertForPayPal(amountDue, currency);
                    checkoutUrl = `${String(tenant.paypal_payment_link).replace(/\/$/, '')}/${paypalConversion.usdAmount.toFixed(2)}USD`;
                } else if (paymentMode === 'manual') {
                    bankInstructions = tenant.bank_transfer_instructions;
                } else if (isLinkGateway(paymentMode)) {
                    const reference = `BK-${String(booking.id).slice(0, 8).toUpperCase()}`;
                    const currency = String(service.currency || 'JMD').toUpperCase();
                    // A payment link charges in the currency it was set up in. When that differs from the
                    // service, convert so a US$50 service is never sent to a JMD link as J$50.
                    const linkCurrency = readGatewaySettings(tenant, paymentMode).currency || 'JMD';
                    const charge = chargeIn(amountDue, currency, linkCurrency);
                    checkoutUrl = buildCheckoutUrl(tenant, paymentMode, { amount: charge.amount, currency: charge.currency, reference });
                    paymentGateway = { key: paymentMode, label: getGateway(paymentMode).label, amount: amountDue, currency, reference, ...charge.shown };
                    await client.query(`UPDATE booking_payments SET external_reference = $1 WHERE id = $2`, [reference, payment.id]);
                } else if (isReceiptGateway(paymentMode)) {
                    const currency = String(service.currency || 'JMD').toUpperCase();
                    // Wallets move one currency (Lynk J$, Zelle/Cash App/Venmo/Wise US$); bank transfer uses the service's.
                    const walletCurrency = paymentMode === 'manual' ? null : receiptCurrency(getGateway(paymentMode), readGatewaySettings(tenant, paymentMode));
                    const charge = chargeIn(amountDue, currency, walletCurrency || currency);
                    paymentGateway = { key: paymentMode, label: getGateway(paymentMode).label, amount: amountDue, currency, ...charge.shown };
                } else if (isOnSiteGateway(paymentMode)) {
                    const config = readGatewaySettings(tenant, paymentMode);
                    paymentGateway = { key: paymentMode, label: getGateway(paymentMode).label, kind: 'offline', amount: amountDue, currency: String(service.currency || 'JMD').toUpperCase(), instructions: config.instructions || getGateway(paymentMode).defaultInstructions };
                }
            }

            if (status !== 'pending_quote_confirmation') await ensureBookingInvoice(booking, tenant, service, client.query.bind(client));
            return { amountDue, currency: service.currency || 'JMD', partySize: quote.partySize, pricingNote: quote.note, booking, checkoutUrl, paypalConversion, bankInstructions, paymentGateway, service_name: service.name };
        });

        // 7. Enqueue Expiration Job if there is a hold
        if (result.booking.status === 'pending_payment' && result.booking.expires_at) {
            const { enqueue } = require('../../services/queue');
            await enqueue('expire-booking-hold', { bookingId: result.booking.id }, {
                startAfter: result.booking.expires_at
            });
        }

        // 8. If confirmed immediately, send emails
        if (result.booking.status === 'confirmed') {
            // Attach service_name so the email template can display it
            const enrichedBooking = { ...result.booking, service_name: result.service_name };
            calendarSync.syncBookingWithExternal(req.tenant.id, enrichedBooking).catch(console.error);
            sendBookingConfirmationNotifications(enrichedBooking, req.tenant).catch(console.error);
        } else if (['pending_payment', 'pending_manual_confirmation', 'pending_after_hours_confirmation', 'pending_quote_confirmation'].includes(result.booking.status)) {
            const enrichedBooking = { ...result.booking, service_name: result.service_name };
            sendBookingPendingReviewEmail(enrichedBooking, req.tenant).catch(console.error);
        }

        // 9. Alert the business team on their phones / dashboard (not the staff member who booked it).
        notifyNewBooking(req.tenant, result.booking, result.service_name, { actorUserId: assisted ? req.user?.id : null });

        res.status(201).json({ success: true, ...result, booking: serializeBooking(result.booking) });

    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        if (err.code === '23505') return res.status(409).json({ error: 'This appointment time is already reserved. Refresh available times.' });
        console.error('[Bookings/Create]', err.message);
        res.status(500).json({ error: 'Failed to create booking. Please try again.' });
    }
}

router.post('/', enforceBookingLimit, createBooking);
router.post('/assisted', authenticate, requireTenantOwnership('staff', 'tenant_admin'), enforceBookingLimit, (req, res) => {
    req.assistedBooking = true;
    return createBooking(req, res);
});

// POST /api/v1/bookings/:id/verify-payment — WiPay Callback / Polling
router.post('/:id/verify-payment', async (req, res) => {
    return res.status(410).json({ error: 'WiPay verification has been retired. PayPal payments are verified by the tenant.' });
    /* istanbul ignore next -- retained temporarily only to recognize old return URLs */
    const bookingId = req.params.id;
    const { transaction_id } = req.body; // Provided by frontend from WiPay URL params

    try {
        const result = await transaction(async (client) => {
            // Lock the booking
            const bRes = await client.query(`SELECT * FROM bookings WHERE id = $1 FOR UPDATE`, [bookingId]);
            if (bRes.rows.length === 0) {
                const err = new Error('Booking not found.'); err.status = 404; throw err;
            }
            const booking = bRes.rows[0];

            if (booking.status === 'confirmed') return booking; // Already processed
            if (booking.status !== 'pending_payment') {
                const err = new Error('Booking is not awaiting payment.'); err.status = 400; throw err;
            }

            // Get tenant
            const tRes = await client.query(`SELECT * FROM tenants WHERE id = $1`, [booking.tenant_id]);
            const tenant = tRes.rows[0];

            // Get payment record
            const pRes = await client.query(`SELECT * FROM booking_payments WHERE booking_id = $1 AND status = 'pending'`, [booking.id]);
            if (pRes.rows.length === 0) {
                const err = new Error('Payment record not found.'); err.status = 404; throw err;
            }
            const payment = pRes.rows[0];

            // Verify with WiPay
            const verification = await wipay.verifyTransaction(transaction_id, payment.id, tenant);
            
            // Normalize WiPay status — accept the same approved states as the webhook route
            const isPaid = ['success', 'approved'].includes((verification.status || '').toLowerCase());
            
            if (isPaid) {
                await client.query(
                    `UPDATE booking_payments SET status = 'paid', external_reference = $1, gateway_response = $2 WHERE id = $3`,
                    [transaction_id, JSON.stringify(verification), payment.id]
                );
                const updatedBookingRes = await client.query(
                    `UPDATE bookings SET status = 'confirmed', updated_at = NOW() WHERE id = $1 RETURNING *`,
                    [booking.id]
                );
                return updatedBookingRes.rows[0];
            } else {
                const err = new Error('Payment verification failed.'); err.status = 400; throw err;
            }
        });

        // Async follow-up
        if (result.status === 'confirmed') {
            const tRes = await query(`SELECT * FROM tenants WHERE id = $1`, [result.tenant_id]);
            calendarSync.syncBookingWithExternal(result.tenant_id, result).catch(console.error);
            sendBookingConfirmationNotifications(result, tRes.rows[0]).catch(console.error);
        }

        res.json({ success: true, booking: serializeBooking(result) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Bookings/Verify]', err.message);
        res.status(500).json({ error: 'Payment verification failed.' });
    }
});

// GET /api/v1/bookings — List bookings (admin)
router.get('/', authenticate, requireRole('staff', 'tenant_admin', 'super_admin'), async (req, res) => {
    const { date, status, search, booking_id, page = 1, limit = 50 } = req.query;
    if (booking_id !== undefined && (typeof booking_id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(booking_id))) {
        return res.status(400).json({ error: 'Invalid booking reference.' });
    }
    const tenantId = req.tenant.id;
    const offset   = (parseInt(page) - 1) * parseInt(limit);

    const conditions = ['b.tenant_id = $1'];
    const params     = [tenantId];
    let p = 2;

    if (booking_id) { conditions.push(`b.id = $${p++}`); params.push(booking_id); }
    if (date)   { conditions.push(`b.booking_date = $${p++}`);   params.push(date); }
    if (status) { conditions.push(`b.status = $${p++}`);          params.push(status); }
    if (search) {
        conditions.push(`(b.name ILIKE $${p} OR b.email ILIKE $${p} OR b.phone ILIKE $${p})`);
        params.push(`%${search}%`); p++;
    }

    const where = conditions.join(' AND ');

    try {
        const [rows, total] = await Promise.all([
            query(
                `SELECT b.*, s.name AS service_name, review_email.status AS review_email_status,
                        pr.id AS pending_request_id, pr.new_date AS pending_new_date, pr.new_time AS pending_new_time,
                        pr.reason_code AS pending_reason_code, pr.reason AS pending_reason,
                        os.amount_due AS on_site_due, os.currency AS on_site_currency
                 FROM bookings b
                 LEFT JOIN services s ON s.id = b.service_id
                 LEFT JOIN email_outbox review_email ON review_email.dedupe_key = 'booking_completed:' || b.id::text
                 LEFT JOIN LATERAL (
                     SELECT id, new_date, new_time, reason_code, reason FROM booking_reschedules
                     WHERE booking_id = b.id AND status = 'pending' ORDER BY created_at DESC LIMIT 1
                 ) pr ON true
                 LEFT JOIN LATERAL (
                     SELECT amount_due, currency FROM booking_payments
                     WHERE booking_id = b.id AND provider = 'on_site' AND status = 'pending' ORDER BY created_at DESC LIMIT 1
                 ) os ON true
                 WHERE ${where}
                 ORDER BY b.booking_date DESC, b.booking_time DESC
                 LIMIT $${p} OFFSET $${p + 1}`,
                [...params, parseInt(limit), offset]
            ),
            query(`SELECT COUNT(*) AS cnt FROM bookings b WHERE ${where}`, params)
        ]);

        res.json({
            bookings: rows.rows.map((row) => ({
                ...serializeBooking(row),
                pending_new_date: formatDateOnlyValue(row.pending_new_date),
                pending_new_time: formatTimeOnlyValue(row.pending_new_time),
                pending_reason_label: CLIENT_REASONS[row.pending_reason_code] || null
            })),
            total:    parseInt(total.rows[0].cnt),
            page:     parseInt(page),
            limit:    parseInt(limit)
        });
    } catch (err) {
        console.error('[Bookings/List]', err.message);
        res.status(500).json({ error: 'Failed to fetch bookings.' });
    }
});

// GET /api/v1/bookings/:id
// GET /api/v1/bookings/reschedule-options — reasons + policy for the admin UI
router.get('/reschedule-options', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    res.json({ staff_reasons: STAFF_REASONS, client_reasons: CLIENT_REASONS, policy: normalizePolicy(req.tenant.reschedule_policy || {}) });
});

router.get('/:id', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    try {
        const result = await query(
            `SELECT * FROM bookings WHERE id = $1 AND tenant_id = $2`,
            [req.params.id, req.tenant.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Booking not found.' });
        res.json({ booking: serializeBooking(result.rows[0]) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch booking.' });
    }
});

async function queueReviewEmail(outbox) {
    if (!outbox) return 'no_email';
    if (outbox.status === 'sent' || outbox.status === 'sending') return outbox.status;
    try {
        await dispatchEmailOutbox(outbox.id);
        return 'pending';
    } catch (err) {
        console.error('[Bookings/ReviewEmail] Could not schedule email:', err.message);
        await query(
            `UPDATE email_outbox SET status='failed', last_error=$2, updated_at=NOW()
             WHERE id=$1 AND status IN ('pending','failed')`, [outbox.id, 'Could not schedule email delivery.']
        ).catch(error => console.error('[Bookings/ReviewEmail]', error.message));
        return 'failed';
    }
}

// PATCH /api/v1/bookings/:id/status (Admin approval logic)
router.patch('/:id/status', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    const { status, note } = req.body;
    const validStatuses = ['confirmed', 'cancelled', 'completed', 'no_show', 'rejected'];
    if (!validStatuses.includes(status)) {
        return res.status(400).json({ error: `Status must be one of: ${validStatuses.join(', ')}.` });
    }
    
    try {
        let previousStatus = null;
        let reviewEmail = null;
        const result = await transaction(async (client) => {
            // Quote requests do not reserve a slot. Serialize their approval with new bookings.
            const approvalTenant = status === 'confirmed'
                ? (await client.query('SELECT * FROM tenants WHERE id = $1 FOR UPDATE', [req.tenant.id])).rows[0]
                : null;
            const bRes = await client.query(`SELECT * FROM bookings WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [req.params.id, req.tenant.id]);
            if (bRes.rows.length === 0) {
                const err = new Error('Booking not found.'); err.status = 404; throw err;
            }
            const booking = bRes.rows[0];
            previousStatus = booking.status;
            if (status === previousStatus) return booking;
            if (['cancelled', 'rejected', 'expired'].includes(previousStatus) ||
                (['completed', 'no_show'].includes(status) && !['confirmed', 'completed', 'no_show'].includes(previousStatus)) ||
                (status === 'confirmed' && ['completed', 'no_show'].includes(previousStatus))) {
                const err = new Error('This booking cannot move to that status. Create a new booking to reserve a released time slot.');
                err.status = 409; throw err;
            }

            if (['pending_after_hours_confirmation', 'pending_quote_confirmation'].includes(booking.status) && status === 'confirmed') {
                const conflicts = await client.query(
                    `SELECT id FROM bookings WHERE tenant_id=$1 AND id<>$2
                     AND status IN (${ACTIVE_BOOKING_STATUSES_SQL})
                     AND start_time < $4 AND end_time > $3`,
                    [req.tenant.id, booking.id, booking.start_time, booking.end_time]
                );
                if (conflicts.rows.length) {
                    const err = new Error('That requested time now conflicts with another booking. Reject the request or arrange another time with the client.'); err.status = 409; throw err;
                }
                if (booking.status === 'pending_quote_confirmation') {
                    const duration = Math.round((new Date(booking.end_time) - new Date(booking.start_time)) / 60000);
                    await validateTenantAvailability(client, approvalTenant, formatDateOnlyValue(booking.booking_date),
                        String(booking.booking_time).slice(0, 5), duration, false);
                    const { rows: [usage] } = await client.query(
                        `SELECT COUNT(*)::int AS count FROM bookings WHERE tenant_id=$1 AND booking_date=$2
                         AND status IN (${ACTIVE_BOOKING_STATUSES_SQL})`, [req.tenant.id, booking.booking_date]);
                    if (usage.count >= MAX_BOOKINGS_PER_DAY) {
                        throw Object.assign(new Error('The maximum number of bookings has been reached for this date.'), { status: 409 });
                    }
                }
                await client.query(
                    `INSERT INTO audit_log (tenant_id,user_id,actor_user_id,action,entity,entity_id,old_status,new_status,note)
                     VALUES ($1,$2,$2,$3,'booking',$4,$5,$6,$7)`,
                    [req.tenant.id, req.user.id, booking.status === 'pending_quote_confirmation' ? 'quote_request_confirmed' : 'after_hours_confirmed',
                        booking.id, booking.status, status, note || (booking.is_after_hours_request ? `After-hours fee: ${booking.after_hours_fee}` : null)]
                );
            }

            // Audit Logging for manual bank transfer approvals/rejections
            if (isReceiptGateway(booking.payment_mode) && ['pending_manual_confirmation', 'pending_after_hours_confirmation'].includes(booking.status)) {
                if (status === 'confirmed' || status === 'rejected') {
                    await client.query(
                        `INSERT INTO audit_log (tenant_id, user_id, actor_user_id, action, entity, entity_id, old_status, new_status, note)
                         VALUES ($1, $2, $3, $4, 'booking', $5, $6, $7, $8)`,
                        [req.tenant.id, req.user.id, req.user.id, booking.payment_mode === 'manual' ? `manual_transfer_${status}` : `${booking.payment_mode}_${status}`, booking.id, booking.status, status, note]
                    );

                    if (status === 'confirmed') {
                        await client.query(`UPDATE booking_payments SET status = 'paid' WHERE booking_id = $1 AND status = 'pending'`, [booking.id]);
                    }
                }
            }
            if ((isLinkGateway(booking.payment_mode) || booking.payment_mode === 'in_person') && ['pending_payment', 'pending_after_hours_confirmation'].includes(booking.status) && (status === 'confirmed' || status === 'rejected')) {
                await client.query(`UPDATE booking_payments SET status=$1 WHERE booking_id=$2 AND status = 'pending'`, [status === 'confirmed' ? 'paid' : 'failed', booking.id]);
                await client.query(`INSERT INTO audit_log (tenant_id,user_id,actor_user_id,action,entity,entity_id,old_status,new_status,note) VALUES ($1,$2,$2,$3,'booking',$4,$5,$6,$7)`, [req.tenant.id,req.user.id,`${booking.payment_mode}_${status}`,booking.id,booking.status,status,note]);
            }

            if (status === 'cancelled' || status === 'rejected') {
                await client.query(`UPDATE booking_payments SET status = 'failed' WHERE booking_id = $1 AND status = 'pending'`, [booking.id]);
            }

            // Pay on site: completing the appointment means the money was collected; a no-show means it was not.
            if (isOnSiteGateway(booking.payment_mode) && (status === 'completed' || status === 'no_show') && previousStatus !== status) {
                await client.query(`UPDATE booking_payments SET status = $1 WHERE booking_id = $2 AND status = 'pending'`, [status === 'completed' ? 'paid' : 'failed', booking.id]);
                await client.query(`INSERT INTO audit_log (tenant_id,user_id,actor_user_id,action,entity,entity_id,old_status,new_status,note) VALUES ($1,$2,$2,$3,'booking',$4,$5,$6,$7)`, [req.tenant.id, req.user.id, status === 'completed' ? 'on_site_payment_collected' : 'on_site_payment_missed', booking.id, booking.status, status, note]);
            }

            const updRes = await client.query(
                `UPDATE bookings SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
                [status, booking.id]
            );
            if (status === 'completed') {
                reviewEmail = await saveBookingReviewEmail(client, updRes.rows[0]);
                await enrollFollowup(client, updRes.rows[0]);
            }
            return updRes.rows[0];
        });

        // Repeated requests are idempotent, including their notifications.
        if (status === previousStatus) return res.json({ success: true, booking: serializeBooking(result) });

        const reviewEmailStatus = status === 'completed' ? await queueReviewEmail(reviewEmail) : undefined;

        // Async tasks
        if (status === 'confirmed') {
            calendarSync.syncBookingWithExternal(req.tenant.id, result).catch(console.error);
            sendBookingConfirmationNotifications(result, req.tenant).catch(console.error);
        } else if (status === 'cancelled' || status === 'rejected') {
            calendarSync.syncBookingWithExternal(req.tenant.id, result).catch(console.error);
            sendBookingCancellationEmail(result, note, req.tenant).catch(console.error);
        }
        notifyBookingStatusChange(req.tenant, result, status, { actorUserId: req.user?.id, actorName: req.user?.name || req.user?.email });

        res.json({ success: true, booking: serializeBooking(result), review_email_status: reviewEmailStatus });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Bookings/StatusUpdate]', err.message);
        res.status(500).json({ error: 'Failed to update booking status.' });
    }
});

// POST /api/v1/bookings/:id/review-email — send or retry for an already completed booking.
router.post('/:id/review-email', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    try {
        const outbox = await transaction(async client => {
            const result = await client.query(
                'SELECT * FROM bookings WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
                [req.params.id, req.tenant.id]
            );
            const booking = result.rows[0];
            if (!booking) throw Object.assign(new Error('Booking not found.'), { status: 404 });
            if (booking.status !== 'completed') throw Object.assign(new Error('Mark the booking completed before sending a review email.'), { status: 409 });
            if (!String(booking.email || '').trim()) throw Object.assign(new Error('This booking has no client email address.'), { status: 422 });
            return saveBookingReviewEmail(client, booking);
        });
        const status = await queueReviewEmail(outbox);
        res.status(status === 'failed' ? 503 : 200).json({
            success: status !== 'failed',
            review_email_status: status,
            ...(status === 'failed' ? { error: 'The review email could not be queued. Please try again.' } : {})
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Bookings/ReviewEmail]', err.message);
        res.status(500).json({ error: 'Could not schedule the review email.' });
    }
});

// POST /api/v1/bookings/:id/cancel — Admin-initiated cancellation with email
router.post('/:id/cancel', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    const { reason } = req.body;
    try {
        const booking = await transaction(async (client) => {
            const fetched = await client.query(`SELECT * FROM bookings WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [req.params.id, req.tenant.id]);
            if (!fetched.rows.length) { const err = new Error('Booking not found.'); err.status = 404; throw err; }
            const current = fetched.rows[0];
            if (current.status === 'cancelled') { const err = new Error('Booking is already cancelled.'); err.status = 400; throw err; }
            await client.query(`UPDATE booking_payments SET status = 'failed' WHERE booking_id = $1 AND status = 'pending'`, [current.id]);
            const updated = await client.query(`UPDATE bookings SET status = 'cancelled', updated_at = NOW() WHERE id = $1 RETURNING *`, [current.id]);
            return updated.rows[0];
        });

        sendBookingCancellationEmail(booking, reason || null, req.tenant).catch(console.error);
        calendarSync.syncBookingWithExternal(req.tenant.id, booking).catch(console.error);
        notifyBookingStatusChange(req.tenant, booking, 'cancelled', { actorUserId: req.user?.id, actorName: req.user?.name || req.user?.email });

        res.json({ success: true });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        res.status(500).json({ error: 'Failed to cancel booking.' });
    }
});


// ── Rescheduling ──────────────────────────────────────────────────────────────
const STAFF_MAX_DAYS_AHEAD = 365;

/**
 * Validate a new date/time for an existing booking and either move it
 * (mode 'apply') or record a pending request (mode 'request').
 * Uses the same schedule, block, overlap and daily-limit rules as new bookings.
 */
async function performReschedule({ tenant, bookingId, date, time, reason, actor, mode = 'apply', allowOutsideHours = false, notifyClient = true }) {
    const timezone = tenant.branding?.timezone || 'America/Jamaica';
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date) {
        const err = new Error('Choose a valid date.'); err.status = 400; throw err;
    }
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        const err = new Error('Choose a valid time.'); err.status = 400; throw err;
    }
    const maxDays = actor.type === 'staff' ? STAFF_MAX_DAYS_AHEAD : MAX_DAYS_AHEAD;
    if (`${date}T${time}` < getTzTimeStr(timezone, MIN_BUFFER_MINS)) {
        const err = new Error('That time has already passed or is too soon. Choose a later time.'); err.status = 400; throw err;
    }
    if (date > getTzTimeStr(timezone, 0, maxDays).split('T')[0]) {
        const err = new Error(`Choose a date within the next ${maxDays} days.`); err.status = 400; throw err;
    }

    return transaction(async (client) => {
        await client.query(`SELECT id FROM tenants WHERE id = $1 FOR UPDATE`, [tenant.id]);
        const current = await client.query(`SELECT * FROM bookings WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [bookingId, tenant.id]);
        if (!current.rows.length) { const err = new Error('Booking not found.'); err.status = 404; throw err; }
        const booking = current.rows[0];
        if (!RESCHEDULABLE_STATUSES.includes(booking.status)) {
            const err = new Error('Only upcoming bookings can be rescheduled.'); err.status = 400; throw err;
        }
        if (formatDateOnlyValue(booking.booking_date) === date && String(booking.booking_time).slice(0, 5) === time) {
            const err = new Error('That is already the booked time. Choose a different time.'); err.status = 400; throw err;
        }

        const svc = booking.service_id ? await client.query(`SELECT duration_minutes, buffer_time_minutes FROM services WHERE id = $1`, [booking.service_id]) : { rows: [] };
        const duration = (Number(svc.rows[0]?.duration_minutes) || 30) + (Number(svc.rows[0]?.buffer_time_minutes) || 0);
        await validateTenantAvailability(client, tenant, date, time, duration, allowOutsideHours);

        const [year, month, day] = date.split('-').map(Number);
        const [hour, minute] = time.split(':').map(Number);
        const times = await client.query(
            `SELECT make_timestamptz($1,$2,$3,$4,$5,0,$6) AS st, make_timestamptz($1,$2,$3,$4,$5,0,$6) + ($7 * interval '1 minute') AS et`,
            [year, month, day, hour, minute, timezone, duration]
        );
        const { st: startTime, et: endTime } = times.rows[0];
        const overlap = await client.query(
            `SELECT id FROM bookings WHERE tenant_id = $1 AND id <> $4 AND status IN (${ACTIVE_BOOKING_STATUSES_SQL})
             AND start_time < $3 AND end_time > $2`,
            [tenant.id, startTime, endTime, booking.id]
        );
        if (overlap.rows.length) { const err = new Error('That time is already taken. Please choose another.'); err.status = 409; throw err; }
        const daily = await client.query(
            `SELECT COUNT(*)::int AS n FROM bookings WHERE tenant_id = $1 AND booking_date = $2 AND id <> $3 AND status IN (${ACTIVE_BOOKING_STATUSES_SQL})`,
            [tenant.id, date, booking.id]
        );
        if (daily.rows[0].n >= MAX_BOOKINGS_PER_DAY) { const err = new Error('That day is fully booked. Please choose another day.'); err.status = 409; throw err; }

        // Only one open request per booking.
        await client.query(`UPDATE booking_reschedules SET status = 'superseded', decided_at = NOW() WHERE booking_id = $1 AND status = 'pending'`, [booking.id]);

        const history = await client.query(
            `INSERT INTO booking_reschedules (booking_id, tenant_id, requested_by, actor_user_id, status, old_date, old_time, old_start,
                new_date, new_time, new_start, new_end, reason_code, reason, client_notified)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
            [booking.id, tenant.id, actor.type, actor.userId || null, mode === 'request' ? 'pending' : 'applied',
             booking.booking_date, booking.booking_time, booking.start_time, date, time, startTime, endTime,
             reason.code, reason.text || null, mode === 'apply' && notifyClient]
        );

        if (mode === 'request') return { booking, previous: booking, request: history.rows[0] };

        const updated = await client.query(
            `UPDATE bookings SET booking_date = $1, booking_time = $2, start_time = $3, end_time = $4,
                reschedule_count = reschedule_count + 1, last_rescheduled_at = NOW(), staff_reminder_sent_at = NULL, updated_at = NOW()
             WHERE id = $5 RETURNING *`,
            [date, time, startTime, endTime, booking.id]
        );
        await client.query(
            `INSERT INTO audit_log (tenant_id, user_id, actor_user_id, action, entity, entity_id, old_status, new_status, note)
             VALUES ($1, $2, $2, $3, 'booking', $4, $5, $5, $6)`,
            [tenant.id, actor.userId || null, `rescheduled_by_${actor.type}`, booking.id, booking.status,
             `${formatDateOnlyValue(booking.booking_date)} ${String(booking.booking_time).slice(0, 5)} → ${date} ${time}${reason.display ? ` · ${reason.display}` : ''}`.slice(0, 500)]
        ).catch(() => {});
        return { booking: updated.rows[0], previous: booking, request: history.rows[0] };
    });
}

/** After a booking moved: calendar, emails, alerts. Never throws. */
function afterReschedule(tenant, result, reason, actor, { notifyClient = true } = {}) {
    const service = result.booking.service_id ? query(`SELECT name FROM services WHERE id = $1`, [result.booking.service_id]).then((r) => r.rows[0]?.name).catch(() => null) : Promise.resolve(null);
    service.then((serviceName) => {
        const enriched = { ...result.booking, service_name: serviceName };
        calendarSync.syncBookingWithExternal(tenant.id, enriched).catch(console.error);
        sendBookingRescheduledEmail(enriched, {
            oldDate: result.previous.booking_date, oldTime: result.previous.booking_time,
            reason: reason.display, by: actor.type, notifyClient
        }, tenant).catch(console.error);
        notifyReschedule(tenant, enriched, result.previous, { reason: reason.display, actor, kind: 'applied' });
    });
}

// POST /api/v1/bookings/:id/reschedule — business moves a booking
router.post('/:id/reschedule', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    const { date, time, reason_code, reason, notify_client = true, allow_outside_hours = false } = req.body || {};
    try {
        const normalized = normalizeReason({ reasonCode: reason_code, reason }, 'staff', { required: true });
        const actor = { type: 'staff', userId: req.user.id, name: req.user.name || req.user.email };
        const result = await performReschedule({
            tenant: req.tenant, bookingId: req.params.id, date, time, reason: normalized, actor,
            allowOutsideHours: allow_outside_hours === true, notifyClient: notify_client !== false
        });
        afterReschedule(req.tenant, result, normalized, actor, { notifyClient: notify_client !== false });
        res.json({ success: true, booking: serializeBooking(result.booking), change: result.request });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Bookings/Reschedule]', err.message);
        res.status(500).json({ error: 'Failed to reschedule the booking.' });
    }
});

// GET /api/v1/bookings/:id/history — reschedules, requests and who made them
router.get('/:id/history', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    try {
        const rows = await query(
            `SELECT r.*, u.name AS actor_name, u.email AS actor_email
             FROM booking_reschedules r LEFT JOIN users u ON u.id = r.actor_user_id
             WHERE r.booking_id = $1 AND r.tenant_id = $2 ORDER BY r.created_at DESC LIMIT 50`,
            [req.params.id, req.tenant.id]
        );
        res.json({
            history: rows.rows.map((r) => ({
                ...r,
                old_date: formatDateOnlyValue(r.old_date), new_date: formatDateOnlyValue(r.new_date),
                old_time: formatTimeOnlyValue(r.old_time), new_time: formatTimeOnlyValue(r.new_time),
                reason_label: (r.requested_by === 'staff' ? STAFF_REASONS : CLIENT_REASONS)[r.reason_code] || null
            }))
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load the booking history.' });
    }
});

// POST /api/v1/bookings/:id/reschedule-requests/:requestId/(approve|decline)
router.post('/:id/reschedule-requests/:requestId/:decision', authenticate, requireRole('staff', 'tenant_admin'), async (req, res) => {
    const { decision, requestId } = req.params;
    if (!['approve', 'decline'].includes(decision) || !/^[0-9a-f-]{36}$/i.test(requestId)) return res.status(400).json({ error: 'Unknown action.' });
    const note = String(req.body?.note || '').replace(/[<>]/g, '').slice(0, 500);
    try {
        const found = await query(`SELECT * FROM booking_reschedules WHERE id = $1 AND booking_id = $2 AND tenant_id = $3`, [requestId, req.params.id, req.tenant.id]);
        const request = found.rows[0];
        if (!request) return res.status(404).json({ error: 'Request not found.' });
        if (request.status !== 'pending') return res.status(409).json({ error: 'This request was already handled.' });
        const actor = { type: 'staff', userId: req.user.id, name: req.user.name || req.user.email };

        if (decision === 'decline') {
            await query(`UPDATE booking_reschedules SET status = 'declined', staff_note = $2, decided_at = NOW(), actor_user_id = COALESCE(actor_user_id, $3) WHERE id = $1`, [requestId, note || null, req.user.id]);
            const booking = (await query(`SELECT * FROM bookings WHERE id = $1`, [req.params.id])).rows[0];
            sendRescheduleDeclinedEmail(booking, request, note, req.tenant).catch(console.error);
            return res.json({ success: true, booking: serializeBooking(booking) });
        }

        const reason = normalizeReason({ reasonCode: request.reason_code, reason: request.reason }, 'client');
        const result = await performReschedule({
            tenant: req.tenant, bookingId: req.params.id,
            date: formatDateOnlyValue(request.new_date), time: String(request.new_time).slice(0, 5),
            reason, actor: { type: 'client', userId: null }
        });
        // performReschedule wrote a fresh 'applied' row; mark the original request handled.
        await query(`UPDATE booking_reschedules SET status = 'applied', staff_note = $2, decided_at = NOW(), actor_user_id = $3 WHERE id = $1`, [requestId, note || null, req.user.id]);
        await query(`DELETE FROM booking_reschedules WHERE id = $1`, [result.request.id]);
        afterReschedule(req.tenant, result, reason, { type: 'client', approvedBy: actor }, { notifyClient: true });
        res.json({ success: true, booking: serializeBooking(result.booking) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Bookings/RescheduleDecision]', err.message);
        res.status(500).json({ error: 'Failed to update the request.' });
    }
});

// Shared with the customer self-service routes (/api/v1/manage).
router.scheduling = { performReschedule, afterReschedule, serializeBooking, formatDateOnlyValue };

module.exports = router;
