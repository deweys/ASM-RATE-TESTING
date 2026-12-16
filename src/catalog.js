// Deterministic fake catalog so URLs are stable across restarts.
function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(0xf0ced);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

const STYLES = [
  'Smoked', 'Country', 'Honey-Glazed', 'Hickory', 'Applewood', 'Peppered', 'Bourbon',
  'Maple', 'Black Forest', 'Lowcountry', 'Sugar-Cured', 'Spiral-Cut', 'Cider-Brined',
];
const KINDS = [
  { name: 'Ham', category: 'whole-hams' },
  { name: 'Half Ham', category: 'whole-hams' },
  { name: 'Ham Steaks', category: 'cuts' },
  { name: 'Ham Hocks', category: 'cuts' },
  { name: 'Prosciutto', category: 'cured' },
  { name: 'Tasso', category: 'cured' },
  { name: 'Speck', category: 'cured' },
];
const EXTRAS = [
  { name: 'Holiday Ham Gift Box', category: 'gifts' },
  { name: 'Ham of the Month Club', category: 'gifts' },
  { name: 'Carving Board', category: 'gear' },
  { name: 'Ham Stand & Knife Set', category: 'gear' },
  { name: 'Brown Sugar Glaze Kit', category: 'pantry' },
  { name: 'Red-Eye Gravy Mix', category: 'pantry' },
  { name: 'Biscuit Starter Pack', category: 'pantry' },
];
const BLURBS = [
  'Slow-smoked over local hardwood for two days.',
  'Dry-rubbed by hand and aged in our Summerville smokehouse.',
  'A crowd-pleaser for holidays, tailgates, and suspiciously large brunches.',
  'Salty, sweet, and a little bit forced.',
  'Cut thick. Ships cold. No regrets.',
  'Our pitmaster calls this one "the reason we exist."',
];
const REVIEWERS = ['Dana W.', 'Marcus T.', 'Priya K.', 'Bo R.', 'Jen L.', 'Carlos M.', 'Aunt Ruth', 'Tom H.', 'Keisha B.'];
const REVIEW_TEXT = [
  'Fed twelve people and still had leftovers for a week.',
  'Shipping was fast and the ice packs were still frozen.',
  'A little salty for my taste but the family loved it.',
  'Best ham I have bought online, no contest.',
  'Glaze kit was a nice touch. Will order again.',
  'Arrived a day late but customer service sorted it out.',
  'My dog has not stopped staring at the fridge.',
];

export const categories = {
  'whole-hams': 'Whole Hams',
  cuts: 'Cuts & Steaks',
  cured: 'Cured & Dry-Aged',
  gifts: 'Gifts',
  gear: 'Gear',
  pantry: 'Pantry',
};

const slugify = (s) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const products = [];
const seen = new Set();
let id = 1001;
while (products.length < 54) {
  const kind = pick(KINDS);
  const name = `${pick(STYLES)} ${kind.name}`;
  if (seen.has(name)) continue;
  seen.add(name);
  products.push({ name, category: kind.category });
}
for (const e of EXTRAS) products.push({ ...e });

for (const p of products) {
  p.id = id++;
  p.slug = slugify(p.name);
  p.price = Math.round((12 + rand() * 140) * 100) / 100;
  p.rating = Math.round((3 + rand() * 2) * 10) / 10;
  p.stock = Math.floor(rand() * 40);
  p.blurb = pick(BLURBS);
  p.weight = p.category === 'gear' ? null : `${(1 + rand() * 14).toFixed(1)} lb`;
  p.reviews = Array.from({ length: Math.floor(rand() * 5) }, () => ({
    author: pick(REVIEWERS),
    stars: 3 + Math.floor(rand() * 3),
    text: pick(REVIEW_TEXT),
    date: new Date(Date.UTC(2026, Math.floor(rand() * 11), 1 + Math.floor(rand() * 27))).toISOString().slice(0, 10),
  }));
}

export const bySlug = new Map(products.map((p) => [p.slug, p]));
export const byId = new Map(products.map((p) => [p.id, p]));
