/**
 * Branded PDF invoice / receipt for a shop order. Uses the business's invoice
 * style (colours, logo, contact details) from Admin → Invoices.
 */
const PDFDocument = require('pdfkit');
const path = require('path');
const { invoiceSettings, logoData } = require('./bookingInvoices');
const { paymentLabel, ORDER_STATUSES } = require('./shop');

function orderInvoiceNumber(order) {
    return `ORD-${order.order_number}`;
}

async function renderOrderInvoice(order, items, tenant) {
    const brand = invoiceSettings(tenant);
    brand.logoData = await logoData(tenant.id, brand.logoUrl).catch(() => '');
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 44, info: { Title: `${orderInvoiceNumber(order)} - ${brand.businessName}`, Author: brand.businessName } });
        doc.registerFont('Invoice', path.join(__dirname, '../assets/fonts/DejaVuSans-Invoice.ttf'));
        doc.registerFont('InvoiceBold', path.join(__dirname, '../assets/fonts/DejaVuSans-Invoice-Bold.ttf'));
        doc.page.margins.bottom = 20;
        const buffers = [];
        doc.on('data', (b) => buffers.push(b));
        doc.on('end', () => resolve(Buffer.concat(buffers)));
        doc.on('error', reject);
        try {
            const currency = order.currency || 'JMD';
            const money = (n) => `${currency} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            const text = (v, x, y, width, size = 10, bold = false, color = '#263044', height) => doc.font(bold ? 'InvoiceBold' : 'Invoice').fontSize(size).fillColor(color).text(String(v ?? ''), x, y, { width, ...(height ? { height, ellipsis: true } : {}) });
            const paid = order.payment_status === 'paid';
            const voided = order.status === 'cancelled';

            doc.rect(0, 0, 596, 10).fill(brand.primaryColor);
            doc.rect(44, 35, 5, 70).fill(brand.accentColor);
            let left = 60;
            if (brand.logoData) {
                try { doc.image(Buffer.from(brand.logoData.split(',')[1], 'base64'), 60, 38, { fit: [65, 65], align: 'center', valign: 'center' }); left = 140; } catch { /* never block the invoice */ }
            }
            text(brand.businessName, left, 38, 350 - left, brand.businessName.length > 60 ? 12 : 18, true, '#182033', 65);
            text(paid ? 'RECEIPT' : 'INVOICE', 365, 38, 185, 24, true, brand.primaryColor);
            text(`${orderInvoiceNumber(order)}`, 365, 72, 185, 10, true);
            text(`Ordered ${new Date(order.created_at).toISOString().slice(0, 10)}`, 365, 91, 185, 9);
            text([brand.address, [brand.email, brand.phone].filter(Boolean).join(' | '), brand.registration].filter(Boolean).join('\n'), 60, 119, 490, 9, false, '#5A6474', 60);
            doc.moveTo(44, 192).lineTo(551, 192).strokeColor('#DDE2EA').stroke();

            text('BILL TO', 44, 210, 235, 9, true, '#687184');
            text(order.customer_name, 44, 228, 235, 12, true, '#182033', 32);
            text([order.customer_email, order.customer_phone].filter(Boolean).join('\n'), 44, 262, 235, 9, false, '#5A6474', 40);
            text('DELIVERY', 320, 210, 230, 9, true, '#687184');
            const addr = order.delivery_address || {};
            const where = order.delivery_kind === 'pickup' ? 'Collect from the business'
                : order.delivery_kind === 'station' ? `Collect at: ${addr.station || '—'}${addr.parish ? `, ${addr.parish}` : ''}`
                    : [addr.line1, addr.line2, addr.town, addr.parish, addr.country].filter(Boolean).join(', ');
            text(`${order.delivery_label}\n${where}\nStatus: ${ORDER_STATUSES[order.status]?.label || order.status}`, 320, 228, 230, 9.5, false, '#263044', 76);

            let y = 314;
            doc.roundedRect(44, y, 507, 28, 5).fill('#F0F2F7');
            text('ITEM', 56, y + 9, 250, 9, true);
            text('QTY', 316, y + 9, 40, 9, true);
            text('PRICE', 360, y + 9, 85, 9, true);
            text('AMOUNT', 450, y + 9, 95, 9, true);
            y += 40;
            const maxRows = 12;
            items.slice(0, maxRows).forEach((item) => {
                text(item.name + (item.variant_label ? `\n${item.variant_label}` : ''), 56, y, 250, 9.5, false, '#263044', 26);
                text(String(item.quantity), 316, y, 40, 9.5);
                text(money(item.unit_price), 360, y, 85, 9.5);
                text(money(item.line_total), 450, y, 95, 9.5, true);
                y += 30;
            });
            if (items.length > maxRows) { text(`+ ${items.length - maxRows} more item(s)`, 56, y, 300, 9, false, '#687184'); y += 18; }
            doc.moveTo(44, y + 4).lineTo(551, y + 4).strokeColor('#DDE2EA').stroke();
            y += 18;

            text('Payment method', 44, y, 220, 9, true, '#687184');
            text(paymentLabel(order.payment_mode), 44, y + 16, 250, 11, false, '#263044', 30);
            text('Subtotal', 330, y, 110, 10); text(money(order.subtotal), 445, y, 106, 10);
            text(order.delivery_label.length > 22 ? 'Delivery' : order.delivery_label, 330, y + 20, 110, 10); text(Number(order.delivery_fee) ? money(order.delivery_fee) : 'Free', 445, y + 20, 106, 10);
            text('Total', 330, y + 44, 110, 12, true, brand.primaryColor); text(money(order.total), 445, y + 44, 106, 12, true, brand.primaryColor);
            text(voided ? 'Order cancelled' : paid ? 'Paid in full' : 'Balance due', 330, y + 68, 110, 10, true);
            text(voided ? '—' : paid ? money(0) : money(order.total), 445, y + 68, 106, 10, true);
            y += 104;
            text(voided ? 'This order was cancelled. Contact the business about any payment or refund.'
                : paid ? 'Thank you! This order has been paid.'
                    : 'Only payments verified by the business appear as paid. An invoice is not proof of payment.', 44, y, 507, 9, false, '#687184', 28);
            y += 34;
            if (y < 700) {
                text('PAYMENT INFORMATION', 44, y, 507, 9, true, '#687184');
                text(brand.paymentInstructions || 'Please arrange any outstanding payment directly with the business.', 44, y + 18, 507, 9, false, '#263044', Math.max(20, 730 - y - 18));
            }
            doc.moveTo(44, 745).lineTo(551, 745).strokeColor(brand.accentColor).stroke();
            text(brand.footer, 44, 758, 507, 9, false, '#5A6474', 36);
            text('Generated by ICSS Bookings', 44, 804, 507, 8, false, '#8A91A0');
            doc.end();
        } catch (err) { doc.end(); reject(err); }
    });
}

async function orderInvoiceAttachment(order, items, tenant) {
    const content = await renderOrderInvoice(order, items, tenant);
    return { filename: `${orderInvoiceNumber(order)}.pdf`, content };
}

module.exports = { renderOrderInvoice, orderInvoiceAttachment, orderInvoiceNumber };
