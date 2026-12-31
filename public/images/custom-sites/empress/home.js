'use strict';

const site = JSON.parse(document.getElementById('empress-site-data').textContent);
const uploadedImage = /^\/media\/[a-f\d-]{36}$/i;

for (const image of document.querySelectorAll('[data-photo]')) {
    const selected = site.content[image.dataset.photo];
    if (uploadedImage.test(selected || '')) image.src = selected;
}

if (uploadedImage.test(site.logo || '')) {
    for (const wordmark of document.querySelectorAll('.wordmark')) {
        const image = document.createElement('img');
        image.src = site.logo;
        image.alt = '';
        wordmark.prepend(image);
        if (site.content['brand.showName'] === 'off') {
            for (const label of wordmark.querySelectorAll('span')) label.hidden = true;
        }
    }
}

const contact = document.getElementById('empress-contact');
const digits = site.contact.phone.replace(/\D/g, '');
if (/^\+?[\d\s().-]+$/.test(site.contact.phone) && digits.length >= 7 && digits.length <= 15) {
    const phone = document.createElement('a');
    phone.className = 'link-button';
    phone.href = 'tel:' + (site.contact.phone.startsWith('+') ? '+' : '') + digits;
    phone.textContent = 'Call Empress';
    contact.append(phone);
}
if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(site.contact.email)) {
    const email = document.createElement('a');
    email.className = 'link-button';
    email.href = 'mailto:' + encodeURIComponent(site.contact.email);
    email.textContent = 'Email Empress';
    contact.append(email);
}
contact.hidden = !contact.children.length;

if ('IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            entry.target.classList.add('shown');
            observer.unobserve(entry.target);
        }
    }, { threshold: .12 });
    document.body.classList.add('motion');
    for (const target of document.querySelectorAll('[data-reveal]')) observer.observe(target);
    document.addEventListener('focusin', event => event.target.closest('[data-reveal]')?.classList.add('shown'));
}
