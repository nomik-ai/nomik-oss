// 🔵 DOMAIN — humanized agent names.
//
// Agents are TEAMMATES with person-like names, not job titles. The seeded fleet
// already follows this: the Oracle is "Nomik" (role "Workspace chief-of-staff"),
// and every squad template gives a `badge` name (Kit, Max, Iris, Sage…) with the
// job title in a SEPARATE `role` field — see workspaces-api templates/seed.ts.
//
// The runtime `request_agent` hire path, by contrast, only carries a `role`
// (the discipline the squad needs, e.g. "Fullstack Developer"). With no badge,
// the s2s /hire path used to name the agent after the role — so hires showed up
// as "Fullstack Developer" instead of a real name. This module is the missing
// piece: a curated pool of short, friendly, person-like names so every hire is
// assigned a humanized name, with `role` kept as the displayed title.
//
// Pure + dependency-free. Names are validated against the entity name rule
// (`^[A-Za-z0-9 -]{2,100}$`) — all entries are plain ASCII letters, 2–6 chars.

// Globally diverse, deliberately so — a Nomik workspace's teammates should feel
// like they come from everywhere. All entries are ASCII transliterations (the
// entity name rule allows only [A-Za-z0-9 -], no diacritics) of real given
// names, grouped by region for maintainability. Order is only the default scan
// order; pickHumanizedName() rotates by roster size so hires don't cluster in
// one region.
export const HUMANIZED_NAME_POOL: readonly string[] = [
  // East Asia (Chinese · Japanese · Korean)
  'Mei', 'Lin', 'Jun', 'Wei', 'Ling', 'Tao', 'Yan', 'Lei', 'Jia', 'Ming', 'Hua',
  'Yuki', 'Haru', 'Ren', 'Aiko', 'Kenji', 'Sora', 'Riko', 'Kaito', 'Nao', 'Emi',
  'Jin', 'Min', 'Soo', 'Joon', 'Yuna', 'Seo', 'Hana',
  // South Asia (Indian · Pakistani · Bangladeshi · Sri Lankan)
  'Aarav', 'Priya', 'Ravi', 'Anaya', 'Arjun', 'Isha', 'Kiran', 'Neha', 'Rohan',
  'Sana', 'Vikram', 'Amara', 'Tara', 'Asha', 'Veer', 'Diya', 'Anil', 'Dev', 'Mira', 'Nila',
  // Middle East & Central Asia (Arabic · Persian · Turkish)
  'Amir', 'Layla', 'Omar', 'Zayd', 'Noor', 'Sami', 'Karim', 'Salma', 'Tariq',
  'Aziz', 'Rana', 'Nadia', 'Farah', 'Hadi', 'Leila', 'Yara', 'Roya', 'Cyrus',
  'Darya', 'Kaveh', 'Soraya', 'Arman', 'Emre', 'Deniz', 'Aylin', 'Kaan', 'Mert',
  // Africa (West · East · Southern)
  'Kofi', 'Ama', 'Zola', 'Thabo', 'Ayo', 'Chidi', 'Nia', 'Kwame', 'Sade',
  'Tendai', 'Femi', 'Imani', 'Jabari', 'Zuri', 'Dayo', 'Ngozi', 'Sefu',
  // Hebrew
  'Noa', 'Eli', 'Adira', 'Lev', 'Maya', 'Avi', 'Talia', 'Tova',
  // Europe (Iberian · Italian · French · German · Dutch)
  'Mateo', 'Sofia', 'Diego', 'Lucia', 'Elena', 'Bruno', 'Carmen', 'Tomas',
  'Ines', 'Luca', 'Marco', 'Chiara', 'Enzo', 'Gia', 'Louis', 'Colette', 'Manon',
  'Theo', 'Remy', 'Margot', 'Hugo', 'Anton', 'Lena', 'Stefan', 'Greta', 'Bram',
  'Sanne', 'Lars',
  // Nordic
  'Soren', 'Astrid', 'Bjorn', 'Freya', 'Ingrid', 'Magnus', 'Sigrid', 'Liv', 'Odin', 'Sven',
  // Slavic & Greek
  'Mila', 'Ivan', 'Anya', 'Petra', 'Yuri', 'Katya', 'Vlad', 'Ola', 'Niko', 'Thea', 'Yanni', 'Cosmo',
  // Southeast Asia (Vietnamese · Indonesian · Malay · Filipino · Thai)
  'Linh', 'Minh', 'Anh', 'Thao', 'Nam', 'Mai', 'Putri', 'Adi', 'Budi', 'Dewi', 'Indah', 'Tala', 'Diwa',
  // Pacific & Polynesian
  'Kai', 'Moana', 'Aroha', 'Nikau', 'Mana', 'Anika',
  // Cross-cultural
  'Aria', 'Nova', 'Sage', 'Quinn', 'Vale', 'Kit',
] as const;

/**
 * Pick a humanized name not already taken in the workspace.
 *
 * @param taken   existing agent display names in the workspace (case-insensitive)
 * @param offset  where to start scanning the pool — pass the current agent count
 *                so sequential hires rotate through the pool instead of always
 *                landing on the first free name.
 *
 * Falls back to a numbered variant ("Aria 2") only if the entire pool is taken,
 * so a >70-agent workspace still gets a unique, valid name.
 */
export function pickHumanizedName(taken: Iterable<string>, offset = 0): string {
  const used = new Set<string>();
  for (const t of taken) {
    if (typeof t === 'string' && t.trim()) used.add(t.trim().toLowerCase());
  }
  const N = HUMANIZED_NAME_POOL.length;
  const start = ((offset % N) + N) % N; // normalize negatives
  for (let i = 0; i < N; i++) {
    const cand = HUMANIZED_NAME_POOL[(start + i) % N];
    if (!used.has(cand.toLowerCase())) return cand;
  }
  // Whole pool taken (a very large workspace) — append the smallest free
  // numeric suffix so the name stays unique and valid.
  const base = HUMANIZED_NAME_POOL[start];
  for (let n = 2; ; n++) {
    const cand = `${base} ${n}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
}
