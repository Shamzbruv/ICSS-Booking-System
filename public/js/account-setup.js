'use strict';

const find = id => document.getElementById(id);
const token = window.location.hash.slice(1);
const dateFormat = new Intl.DateTimeFormat('en-JM', {
    dateStyle: 'long', timeZone: 'America/Jamaica'
});

async function showAccount() {
    if (!/^[a-f0-9]{64}$/.test(token)) {
        find('result').textContent = 'Open the private setup link provided by ICSS Bookings.';
        return;
    }
    try {
        const response = await fetch('/api/v1/auth/existing-account-setup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
            cache: 'no-store'
        });
        const setup = await response.json();
        if (!response.ok) {
            find('result').textContent = setup.error || 'This setup link could not be opened.';
            return;
        }
        find('name').textContent = setup.name;
        find('result').hidden = true;
        find('sign-in').href = setup.signInUrl;
        find('reset').href = setup.resetUrl;
        find('account').hidden = false;

        if (setup.trialEndsAt && Date.parse(setup.trialEndsAt) > Date.now()) {
            find('trial').textContent = 'Your free trial runs through ' + dateFormat.format(new Date(setup.trialEndsAt)) + ' (Jamaica time).';
            find('trial').hidden = false;
        }
        if (setup.invoice) {
            const { monthlyAmount, currency, firstIssueDate } = setup.invoice;
            const amount = new Intl.NumberFormat('en-JM', { style: 'currency', currency, currencyDisplay: 'code' }).format(monthlyAmount);
            find('billing').textContent = 'The first monthly Fygaro invoice for ' + amount + ' is scheduled for ' +
                dateFormat.format(new Date(firstIssueDate)) + '. The invoice will arrive by email.';
        } else {
            find('billing').textContent = 'You can finish setting up dashboard access here. ICSS Bookings will follow up with your billing details.';
        }
    } catch {
        find('result').textContent = 'The setup page could not connect. Refresh to try again.';
    }
}

showAccount();
