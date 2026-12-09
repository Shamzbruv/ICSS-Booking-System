/**
 * Sample shops for the template demos (/demo/:theme?shop=1), so visitors can
 * see exactly how a store looks in every template before they sign up.
 * Nothing here is ever written to the database.
 */
import { productArt } from './productArt';

// [shape, name, label subtitle, price, compareAt, category, description, variants?]
const CATALOG = {
  hairdresser: [
    ['bundle', 'Body Wave Bundle', '100% human hair', 12000, 15000, 'Hair', 'Soft, full Brazilian body wave. Can be dyed and heat styled.', ['Length', [['18 inch', 12000], ['22 inch', 15500], ['26 inch', 19000]]]],
    ['jar', 'Edge Control', 'Strong hold', 1800, null, 'Hair care', 'All-day hold with no flakes. Infused with castor oil.'],
    ['dropper', 'Growth Oil', 'Rosemary & mint', 2600, null, 'Hair care', 'Lightweight scalp oil for thicker, healthier edges.'],
    ['bundle', 'Braiding Hair Pack', 'Pre-stretched', 1500, null, 'Hair', 'Itch-free, pre-stretched braiding hair. 3 packs.', ['Colour', [['1B Natural black', 1500], ['30 Auburn', 1500], ['613 Blonde', 1700]]]],
    ['card', 'Gift Card', 'Salon gift card', 5000, null, 'Gifts', 'Treat someone to a fresh style.', ['Amount', [['$5,000', 5000], ['$10,000', 10000], ['$20,000', 20000]]]]
  ],
  barber: [
    ['dropper', 'Beard Oil', 'Cedar & lime', 2200, null, 'Beard care', 'Softens and tames. Smells like a fresh cut.'],
    ['jar', 'Matte Pomade', 'Medium hold', 2400, 2900, 'Styling', 'Natural finish that holds all day.'],
    ['bottle', 'Aftershave Tonic', 'Cool bay rum', 2000, null, 'Shave', 'Classic bay rum splash. Soothes after a lineup.'],
    ['tee', 'Shop Tee', 'Fresh cuts only', 3500, null, 'Merch', 'Heavyweight cotton tee.', ['Size', [['S', 3500], ['M', 3500], ['L', 3500], ['XL', 3800]]]],
    ['box', 'Grooming Kit', 'Gift set', 7500, 9000, 'Gifts', 'Beard oil, pomade, comb and tonic in a gift box.']
  ],
  'nail-tech': [
    ['polish', 'Gel Polish', 'Cherry gloss', 1600, null, 'Polish', 'Long-lasting gel colour. Cure under LED.', ['Shade', [['Cherry gloss', 1600], ['Nude blush', 1600], ['Midnight', 1600]]]],
    ['dropper', 'Cuticle Oil', 'Almond & vit E', 1200, null, 'Care', 'Keeps cuticles soft between appointments.'],
    ['box', 'Press-On Set', 'Custom fit', 4500, 5500, 'Press-ons', 'Hand-painted press-on set with glue and file.'],
    ['pump', 'Hand Cream', 'Shea & coconut', 1900, null, 'Care', 'Rich, non-greasy hand cream.'],
    ['card', 'Gift Card', 'Nail studio', 4000, null, 'Gifts', 'Perfect for birthdays.']
  ],
  spa: [
    ['candle', 'Aroma Candle', 'Lemongrass', 3200, null, 'Home', 'Soy wax, 40-hour burn.'],
    ['dropper', 'Massage Oil', 'Lavender calm', 2800, null, 'Body', 'Cold-pressed oils with lavender.'],
    ['jar', 'Body Butter', 'Cocoa & shea', 2500, 3000, 'Body', 'Deeply moisturising whipped butter.'],
    ['box', 'Spa Gift Set', 'Relax at home', 9500, 11500, 'Gifts', 'Candle, oil, body butter and bath salts.'],
    ['card', 'Spa Gift Card', 'Give calm', 8000, null, 'Gifts', 'Redeem on any treatment.']
  ],
  fitness: [
    ['bottle', 'Shaker Bottle', '700 ml', 1800, null, 'Gear', 'Leak-proof shaker with mixing ball.'],
    ['jar', 'Whey Protein', 'Vanilla', 9800, 11000, 'Nutrition', '24g protein per scoop. 2 lb tub.', ['Flavour', [['Vanilla', 9800], ['Chocolate', 9800], ['Strawberry', 9800]]]],
    ['tee', 'Training Tee', 'Pulse studio', 3800, null, 'Apparel', 'Breathable, sweat-wicking fabric.', ['Size', [['S', 3800], ['M', 3800], ['L', 3800], ['XL', 3800]]]],
    ['box', 'Resistance Bands', 'Set of 5', 3500, null, 'Gear', 'Five strengths for home workouts.'],
    ['card', 'Class Pack', '10 classes', 15000, 18000, 'Memberships', 'Ten drop-in classes, valid 3 months.']
  ],
  health: [
    ['bottle', 'Daily Vitamins', '60 capsules', 3200, null, 'Wellness', 'Multivitamin for adults.'],
    ['pump', 'Hand Sanitiser', '70% alcohol', 900, null, 'Essentials', 'Kills 99.9% of germs.'],
    ['box', 'First Aid Kit', 'Home & car', 4800, 5500, 'Essentials', '60-piece kit for home or car.'],
    ['jar', 'Healing Balm', 'Aloe & calendula', 1700, null, 'Wellness', 'For dry skin and minor irritation.']
  ],
  photography: [
    ['card', 'Fine Art Print', 'Blue Mountains', 6500, null, 'Prints', 'Archival print on matte paper.', ['Size', [['8 × 10 in', 6500], ['11 × 14 in', 9500], ['16 × 20 in', 14500]]]],
    ['book', 'Photo Book', 'Island light', 7500, 8500, 'Books', '40 pages of Jamaican landscapes.'],
    ['box', 'Preset Pack', 'Lightroom', 3000, null, 'Digital', '12 warm, tropical presets. Emailed to you.'],
    ['card', 'Session Gift Card', 'Portrait session', 15000, null, 'Gifts', 'One-hour portrait session.']
  ],
  mechanic: [
    ['spray', 'Brake Cleaner', '500 ml', 1500, null, 'Fluids', 'Fast-drying, residue-free.'],
    ['bottle', 'Engine Oil', '5W-30 synthetic', 6800, 7500, 'Fluids', 'Full synthetic, 4 litres.'],
    ['box', 'Wiper Blades', 'Pair', 3200, null, 'Parts', 'All-weather blades. Tell us your car model.', ['Size', [['18 inch', 3200], ['20 inch', 3400], ['24 inch', 3600]]]],
    ['bottle', 'Coolant', 'Ready to use', 2400, null, 'Fluids', 'Pre-mixed long-life coolant.']
  ],
  detailing: [
    ['spray', 'Quick Detailer', 'Gloss boost', 2500, null, 'Exterior', 'Spray-on shine between washes.'],
    ['bottle', 'Ceramic Shampoo', 'pH neutral', 2900, 3400, 'Wash', 'Safe on coatings and wax.'],
    ['spray', 'Interior Cleaner', 'Fresh linen', 2200, null, 'Interior', 'Cleans dash, seats and trim.'],
    ['box', 'Microfibre Pack', '6 towels', 2600, null, 'Tools', 'Plush towels that won’t scratch.']
  ],
  cleaning: [
    ['spray', 'All-Purpose Spray', 'Citrus', 1200, null, 'Cleaners', 'Plant-based, safe around kids and pets.'],
    ['bottle', 'Floor Cleaner', 'Lavender', 1500, null, 'Cleaners', 'Concentrated, 1 litre.'],
    ['box', 'Starter Kit', 'Home refresh', 5200, 6000, 'Kits', 'Everything to deep-clean a small home.'],
    ['card', 'Cleaning Voucher', '1 deep clean', 12000, null, 'Gifts', 'Gift a spotless home.']
  ],
  landscaping: [
    ['bottle', 'Plant Food', 'All purpose', 1800, null, 'Garden', 'Feeds flowers, fruit and lawns.'],
    ['box', 'Seed Collection', 'Herb garden', 1500, null, 'Garden', 'Basil, thyme, scallion and mint.'],
    ['jar', 'Potting Mix', '10 lb bag', 2200, null, 'Garden', 'Rich mix for pots and beds.'],
    ['tee', 'Garden Gloves', 'Pair', 1300, null, 'Tools', 'Breathable, thorn-resistant gloves.']
  ],
  'home-repairs': [
    ['box', 'Tool Kit', '45 pieces', 7800, 9200, 'Tools', 'Every tool for small repairs.'],
    ['spray', 'Lubricant Spray', 'Multi-use', 1200, null, 'Supplies', 'Stops squeaks and rust.'],
    ['jar', 'Wood Filler', 'Paintable', 1100, null, 'Supplies', 'Fills cracks and holes.'],
    ['card', 'Handyman Voucher', '2 hours', 9000, null, 'Gifts', 'Two hours of handyman help.']
  ],
  law: [
    ['book', 'Will Starter Guide', 'Plain English', 3500, null, 'Guides', 'Understand wills and estates in Jamaica.'],
    ['book', 'Property Buyer Guide', 'Step by step', 3500, null, 'Guides', 'What to know before you buy land or a home.'],
    ['card', 'Consultation Voucher', '30 minutes', 8000, null, 'Services', 'A prepaid 30-minute consultation.']
  ],
  events: [
    ['box', 'Party Favour Box', 'Set of 10', 4500, null, 'Party', 'Filled, ribboned favour boxes.'],
    ['candle', 'Table Candles', 'Gold glow', 2800, null, 'Decor', 'Set of 6 LED candles.'],
    ['card', 'Planning Gift Card', 'Event planning', 20000, null, 'Gifts', 'Towards any planning package.']
  ],
  'party-rentals': [
    ['box', 'Balloon Kit', '50 balloons', 3800, 4500, 'Party', 'Garland kit with pump and tape.', ['Colours', [['Gold & white', 3800], ['Pink & rose', 3800], ['Black & silver', 3800]]]],
    ['candle', 'LED Candles', 'Set of 12', 3200, null, 'Decor', 'Flameless, warm white.'],
    ['box', 'Table Runner', 'Satin', 1800, null, 'Decor', 'Satin runner, 3 metres.']
  ],
  'car-rental': [
    ['box', 'Car Phone Mount', 'Magnetic', 2500, null, 'Accessories', 'Fits all phones.'],
    ['box', 'Travel Kit', 'Road ready', 4200, null, 'Accessories', 'Charger, mount, sanitiser and snacks.'],
    ['card', 'Rental Gift Card', '1 day', 9000, null, 'Gifts', 'One day of rental, any car.']
  ],
  catering: [
    ['jar', 'Jerk Seasoning', 'Hot & smoky', 1400, null, 'Pantry', 'Our signature wet jerk rub.'],
    ['bottle', 'Scotch Bonnet Sauce', 'Fiery', 1200, null, 'Pantry', 'Small batch pepper sauce.'],
    ['box', 'Rum Cake', 'Whole cake', 5500, 6500, 'Bakery', 'Rich, boozy Jamaican rum cake.', ['Size', [['Small', 3500], ['Whole', 5500]]]],
    ['jar', 'Sorrel Concentrate', 'Holiday blend', 2200, null, 'Drinks', 'Just add water.']
  ],
  tutoring: [
    ['book', 'CSEC Maths Workbook', 'Past papers', 3200, 3800, 'Books', 'Worked solutions to recent papers.'],
    ['book', 'GSAT / PEP Guide', 'Grade 6', 2800, null, 'Books', 'Practice for every PEP component.'],
    ['card', 'Tutoring Pack', '5 sessions', 15000, null, 'Packages', 'Five one-hour sessions.']
  ],
  musicians: [
    ['tee', 'Tour Tee', 'Live in Kingston', 4000, null, 'Merch', 'Limited edition tour tee.', ['Size', [['S', 4000], ['M', 4000], ['L', 4000], ['XL', 4200]]]],
    ['card', 'Vinyl Record', 'Island Sound', 6500, null, 'Music', '12" vinyl, signed.'],
    ['box', 'Guitar Strings', 'Light gauge', 1800, null, 'Gear', 'Bright, long-lasting strings.']
  ],
  universal: [
    ['box', 'Signature Gift Box', 'Best seller', 6500, 7500, 'Gifts', 'Our favourite products in one box.'],
    ['tee', 'Branded Tee', 'Our logo', 3500, null, 'Merch', 'Soft cotton tee.', ['Size', [['S', 3500], ['M', 3500], ['L', 3500]]]],
    ['bottle', 'Starter Kit', 'Everything you need', 4200, null, 'Kits', 'A great place to start.'],
    ['card', 'Gift Card', 'Any service', 5000, null, 'Gifts', 'Redeem on anything we offer.']
  ]
};

const ALIASES = { hair: 'hairdresser', nails: 'nail-tech', medical: 'health' };

export function demoProducts(themeKey, preset) {
  const list = CATALOG[themeKey] || CATALOG[ALIASES[themeKey]] || CATALOG.universal;
  const colors = preset?.site?.style?.colors || {};
  const primary = /^#[0-9a-f]{6}$/i.test(colors.primary || '') ? colors.primary : '#6d28d9';
  const accent = /^#[0-9a-f]{6}$/i.test(colors.accent || '') ? colors.accent : primary;
  return list.map(([shape, name, sub, price, compare, category, description, variants], index) => {
    const color = index % 3 === 1 && accent !== primary ? accent : primary;
    const id = `demo-${themeKey}-p${index}`;
    const [variantLabel, options] = variants || ['', []];
    return {
      id,
      name,
      description,
      category,
      price,
      compare_at_price: compare,
      currency: 'JMD',
      images: [productArt(shape, color, name.split(' ').slice(0, 2).join(' '), sub)],
      variant_label: variantLabel,
      variants: options.map(([label, p], i) => ({ id: `${id}-v${i}`, label, price: p, inStock: !(index === 0 && i === options.length - 1 && options.length > 2) })),
      inStock: true,
      lowStock: index === 1 ? 3 : null,
      max_per_order: 0,
      featured: index < 4,
      pickup_only: false
    };
  });
}

export const DEMO_DELIVERY = [
  { key: 'pickup', label: 'In-store pickup', kind: 'pickup', fee: 0, eta: 'Ready in 1–2 business days', description: 'Collect your order from us.' },
  { key: 'local_delivery', label: 'Local delivery (our rider)', kind: 'address', fee: 800, eta: 'Same or next day', description: 'We bring it to your door.' },
  { key: 'knutsford', label: 'Knutsford Express', kind: 'station', fee: 1000, eta: '1–2 business days', description: 'Collect at the Knutsford Express office you choose. Bring your ID.', stationLabel: 'Knutsford Express office to collect from' },
  { key: 'bearer', label: 'Bearer (bus / route taxi)', kind: 'station', fee: 700, eta: 'Same or next day', description: 'Sent with a bus or taxi bearer to the agreed bus park.', stationLabel: 'Bus park, stop or meeting point' },
  { key: 'zipmail', label: 'ZipMail (Jamaica Post courier)', kind: 'address', fee: 900, eta: '1–3 business days', description: 'Jamaica Post’s express courier to your address.' }
];

export const DEMO_PAYMENTS = [
  { key: 'fygaro', label: 'Fygaro', kind: 'link' },
  { key: 'lynk', label: 'Lynk', kind: 'receipt', handle: '@yourbusiness' },
  { key: 'manual', label: 'Bank Transfer', kind: 'receipt', instructions: 'NCB Savings 000-000-000 · Your Business Ltd' },
  { key: 'cash_on_pickup', label: 'Pay when you collect', kind: 'offline' },
  { key: 'cash_on_delivery', label: 'Cash on delivery', kind: 'offline' }
];

export function demoShopData(themeKey, preset) {
  const products = demoProducts(themeKey, preset);
  return {
    shop: {
      enabled: true,
      title: 'Shop',
      intro: 'Take the experience home. Order online and collect in store, or get it delivered anywhere in Jamaica.',
      currency: 'JMD',
      freeDeliveryOver: 20000,
      minOrder: 0,
      pickup: { address: preset?.demo?.location || 'Kingston', hours: 'Mon – Sat, 9:00 am – 6:00 pm', instructions: 'Show your order number at the front desk.' },
      policies: { returns: 'Unopened items can be returned within 7 days with your receipt.', notes: '' },
      parishes: ['Kingston', 'St. Andrew', 'St. Catherine', 'Clarendon', 'Manchester', 'St. Elizabeth', 'Westmoreland', 'Hanover', 'St. James', 'Trelawny', 'St. Ann', 'St. Mary', 'Portland', 'St. Thomas'],
      deliveryOptions: DEMO_DELIVERY,
      paymentMethods: DEMO_PAYMENTS
    },
    products,
    categories: [...new Set(products.map((p) => p.category))]
  };
}
