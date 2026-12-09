export function formatMoney(amount, currency = 'JMD') {
  const n = Number(amount || 0);
  const digits = Number.isInteger(n) ? 0 : 2;
  const text = n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: 2 });
  if (currency === 'JMD') return `J$${text}`;
  if (currency === 'USD') return `US$${text}`;
  return `${currency} ${text}`;
}

export const STATUS_STEPS = {
  pickup: [
    { key: 'placed', label: 'Order placed' },
    { key: 'confirmed', label: 'Confirmed' },
    { key: 'processing', label: 'Packing' },
    { key: 'ready_for_pickup', label: 'Ready for pickup' },
    { key: 'completed', label: 'Collected' }
  ],
  delivery: [
    { key: 'placed', label: 'Order placed' },
    { key: 'confirmed', label: 'Confirmed' },
    { key: 'processing', label: 'Packing' },
    { key: 'shipped', label: 'On the way' },
    { key: 'completed', label: 'Delivered' }
  ]
};

const RANK = { pending_payment: 0, payment_review: 0, confirmed: 1, processing: 2, ready_for_pickup: 3, shipped: 3, completed: 4 };

export function stepIndex(status) {
  return RANK[status] ?? 0;
}

/** Shrink a photo of a payment receipt before upload (keeps text readable). */
export function compressImage(file, maxSide = 1600, quality = 0.82) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(png|jpeg|webp|heic|heif)$/i.test(file.type)) { reject(new Error('Choose a photo or screenshot (PNG, JPG or WebP).')); return; }
    if (file.size > 15 * 1024 * 1024) { reject(new Error('That image is too large. Please choose one under 15 MB.')); return; }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('We couldn’t read that image.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('We couldn’t read that image. Try a screenshot instead.'));
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
