export const PORT = Number(process.env.PORT || 3000);
export const HOST = process.env.HOST || '127.0.0.1';
export const DB_PATH = process.env.DB_PATH || new URL('../data/booking.db', import.meta.url).pathname;

export const HOLD_TTL_DEFAULT_MS = 5 * 60 * 1000; // 5 minutes (production default)
export const HOLD_TTL_MIN_MS = 5 * 1000;          // 5 seconds (for testing/demo expiry)
export const HOLD_TTL_MAX_MS = 10 * 60 * 1000;    // 10 minutes max
export const MAX_SEATS_PER_HOLD = 6;
export const EXPIRY_SWEEP_INTERVAL_MS = 1000;     // Sweep expired holds every 1s

export const CONVENIENCE_FEE_RATE = 0.08; // 8% platform fee
export const GST_RATE = 0.18;             // 18% GST on convenience fee

export const DEFAULT_EVENT = {
  id: 'EVT-COLDPLAY-2026',
  title: 'Coldplay: Music of the Spheres',
  subtitle: 'World Tour · Live in Mumbai',
  venue: 'DY Patil Stadium',
  city: 'Navi Mumbai',
  eventDate: 'Sat, 18 Jan 2027 · 6:00 PM IST',
  gatesOpen: '4:00 PM IST',
  category: 'Concert · Pop / Rock',
  language: 'English',
  duration: '3 hrs 30 mins',
  ageLimit: '5 yrs+',
  badge: 'FAST FILLING',
};

// Carefully curated stadium seat layout: 168 interactive seats across 4 pricing tiers
// Each tier maps to a real stadium gate and distinct color on the seat map
export const SEAT_ZONES = [
  {
    zone: 'VIP',
    displayName: 'VIP Floor Pit',
    price: 12500,
    gate: 'Gate A — Red Carpet',
    color: '#a855f7',
    rows: ['A', 'B'],
    seatsPerRow: 10,
    description: 'Standing/front barricade zone closest to the main stage',
  },
  {
    zone: 'PLATINUM',
    displayName: 'Platinum Lower',
    price: 7500,
    gate: 'Gate B — West Stand',
    color: '#f84464',
    rows: ['C', 'D', 'E'],
    seatsPerRow: 12,
    description: 'Center lower bowl with unobstructed panoramic acoustics',
  },
  {
    zone: 'GOLD',
    displayName: 'Gold Mid Bowl',
    price: 4500,
    gate: 'Gate C — East Stand',
    color: '#eab308',
    rows: ['F', 'G', 'H', 'J'],
    seatsPerRow: 14,
    description: 'Elevated sightlines ideal for full stadium light-show view',
  },
  {
    zone: 'SILVER',
    displayName: 'Silver Upper Deck',
    price: 2500,
    gate: 'Gate D — North Stand',
    color: '#38bdf8',
    rows: ['K', 'L', 'M', 'N'],
    seatsPerRow: 14,
    description: 'Great value upper tier with direct LED screen alignment',
  },
];

export function calculatePricing(baseSubtotal) {
  const convenienceFee = Math.round(baseSubtotal * CONVENIENCE_FEE_RATE);
  const gst = Math.round(convenienceFee * GST_RATE);
  return {
    subtotal: baseSubtotal,
    convenienceFee,
    gst,
    payableAmount: baseSubtotal + convenienceFee + gst,
  };
}
