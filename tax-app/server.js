'use strict';

const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.TAX_PORT || 3001;

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'tax.db'));

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Schema
db.exec(`
  CREATE TABLE IF NOT EXISTS income (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    label    TEXT    NOT NULL,
    amount   REAL    NOT NULL,
    category TEXT    NOT NULL DEFAULT 'w2',
    tax_year INTEGER NOT NULL DEFAULT 2025
  );
  CREATE TABLE IF NOT EXISTS deductions (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    label    TEXT    NOT NULL,
    amount   REAL    NOT NULL,
    category TEXT    NOT NULL DEFAULT 'other',
    tax_year INTEGER NOT NULL DEFAULT 2025
  );
  CREATE TABLE IF NOT EXISTS profile (
    id            INTEGER PRIMARY KEY DEFAULT 1,
    filing_status TEXT    NOT NULL DEFAULT 'single',
    age           INTEGER NOT NULL DEFAULT 35,
    state         TEXT    NOT NULL DEFAULT 'CA',
    contrib_401k  REAL    NOT NULL DEFAULT 0,
    contrib_ira   REAL    NOT NULL DEFAULT 0,
    contrib_hsa   REAL    NOT NULL DEFAULT 0,
    has_hdhp      INTEGER NOT NULL DEFAULT 0,
    self_employed INTEGER NOT NULL DEFAULT 0
  );
`);

if (!db.prepare('SELECT id FROM profile WHERE id=1').get()) {
  db.prepare('INSERT INTO profile (id) VALUES (1)').run();
}

// 2025 Federal Tax Brackets
const TAX = {
  single: {
    brackets: [
      { to: 11925,    rate: 0.10 },
      { to: 48475,    rate: 0.12 },
      { to: 103350,   rate: 0.22 },
      { to: 197300,   rate: 0.24 },
      { to: 250525,   rate: 0.32 },
      { to: 626350,   rate: 0.35 },
      { to: Infinity, rate: 0.37 },
    ],
    std: 15000,
  },
  married: {
    brackets: [
      { to: 23850,    rate: 0.10 },
      { to: 96950,    rate: 0.12 },
      { to: 206700,   rate: 0.22 },
      { to: 394600,   rate: 0.24 },
      { to: 501050,   rate: 0.32 },
      { to: 751600,   rate: 0.35 },
      { to: Infinity, rate: 0.37 },
    ],
    std: 30000,
  },
  hoh: {
    brackets: [
      { to: 17000,    rate: 0.10 },
      { to: 64850,    rate: 0.12 },
      { to: 103350,   rate: 0.22 },
      { to: 197300,   rate: 0.24 },
      { to: 250500,   rate: 0.32 },
      { to: 626350,   rate: 0.35 },
      { to: Infinity, rate: 0.37 },
    ],
    std: 22500,
  },
};

const LIMITS = {
  k401_base: 23500,
  k401_catchup: 7500,
  k401_super: 11250,
  ira_base: 7000,
  ira_catchup: 1000,
  hsa_individual: 4300,
  hsa_family: 8550,
  sep_max: 70000,
};

function getBrackets(fs) { return (TAX[fs] || TAX.single).brackets; }
function getStdDed(fs)   { return (TAX[fs] || TAX.single).std; }

function calcTax(taxable, fs) {
  let tax = 0, prev = 0;
  for (const { to, rate } of getBrackets(fs)) {
    const slice = Math.min(taxable, to) - prev;
    if (slice <= 0) break;
    tax += slice * rate;
    prev = to;
  }
  return tax;
}

function getMargRate(taxable, fs) {
  for (const { to, rate } of getBrackets(fs)) {
    if (taxable <= to) return rate;
  }
  return 0.37;
}

function getBracketBreakdown(taxable, fs) {
  const rows = [];
  let prev = 0;
  for (const { to, rate } of getBrackets(fs)) {
    const slice = Math.min(taxable, to) - prev;
    if (slice <= 0) break;
    rows.push({ rate, income: slice, tax: slice * rate, from: prev, to: Math.min(taxable, to) });
    prev = to;
    if (taxable <= to) break;
  }
  return rows;
}

function get401kLimit(age) {
  if (age >= 60 && age <= 63) return LIMITS.k401_base + LIMITS.k401_super;
  if (age >= 50) return LIMITS.k401_base + LIMITS.k401_catchup;
  return LIMITS.k401_base;
}

function buildOpportunities(grossIncome, profile, totalItemized, stdDed) {
  const ops = [];
  const mr = getMargRate(Math.max(0, grossIncome - stdDed), profile.filing_status);

  const limit401k = get401kLimit(profile.age);
  const rem401k = Math.max(0, limit401k - (profile.contrib_401k || 0));
  if (rem401k > 0) {
    ops.push({
      id: 'max_401k',
      title: 'Maximize 401(k) Contributions',
      description: `You have $${rem401k.toLocaleString()} of unused 401(k) room (2025 limit: $${limit401k.toLocaleString()}).`,
      savings: +(rem401k * mr).toFixed(2),
      action: `Increase payroll deferrals to contribute $${rem401k.toLocaleString()} more before Dec 31.`,
      category: 'Retirement',
      priority: 'high',
    });
  }

  const maxIRA = profile.age >= 50 ? LIMITS.ira_base + LIMITS.ira_catchup : LIMITS.ira_base;
  const remIRA = Math.max(0, maxIRA - (profile.contrib_ira || 0));
  const iraPhaseout = profile.filing_status === 'married' ? 137000 : 87000;
  if (remIRA > 0) {
    if (grossIncome < iraPhaseout) {
      ops.push({
        id: 'trad_ira',
        title: 'Traditional IRA Contribution',
        description: `Contribute up to $${maxIRA.toLocaleString()} to a Traditional IRA for a direct tax deduction.`,
        savings: +(remIRA * mr).toFixed(2),
        action: `Open or fund a Traditional IRA with $${remIRA.toLocaleString()}.`,
        category: 'Retirement',
        priority: 'high',
      });
    } else {
      ops.push({
        id: 'backdoor_roth',
        title: 'Backdoor Roth IRA',
        description: 'Your income exceeds the Roth limit. A backdoor Roth conversion offers tax-free growth.',
        savings: null,
        action: 'Make a non-deductible Traditional IRA contribution, then convert to Roth. Consult a tax advisor.',
        category: 'Retirement',
        priority: 'medium',
      });
    }
  }

  if (profile.has_hdhp) {
    const maxHSA = profile.filing_status === 'married' ? LIMITS.hsa_family : LIMITS.hsa_individual;
    const remHSA = Math.max(0, maxHSA - (profile.contrib_hsa || 0));
    if (remHSA > 0) {
      ops.push({
        id: 'hsa',
        title: 'Maximize HSA (Triple Tax Advantage)',
        description: 'Contributions deducted, grows tax-free, withdrawals for medical are tax-free.',
        savings: +(remHSA * mr).toFixed(2),
        action: `Contribute $${remHSA.toLocaleString()} more to your HSA before April 15.`,
        category: 'Healthcare',
        priority: 'high',
      });
    }
  } else {
    ops.push({
      id: 'consider_hdhp',
      title: 'Consider Switching to HDHP + HSA',
      description: 'A High-Deductible Health Plan unlocks HSA contributions—the only triple-tax-advantaged account.',
      savings: null,
      action: 'Compare total costs of your current plan vs. HDHP to evaluate if HSA savings justify the switch.',
      category: 'Healthcare',
      priority: 'medium',
    });
  }

  if (totalItemized > 0 && totalItemized < stdDed) {
    const gap = stdDed - totalItemized;
    if (gap < stdDed * 0.35) {
      ops.push({
        id: 'bunch',
        title: 'Bunch Deductions to Beat Standard Deduction',
        description: `You're only $${gap.toLocaleString()} away from exceeding the $${stdDed.toLocaleString()} standard deduction.`,
        savings: +(gap * mr).toFixed(2),
        action: 'Prepay deductible expenses or bunch 2 years of charitable donations into this tax year.',
        category: 'Deductions',
        priority: 'medium',
      });
    }
  }

  if (grossIncome > 60000) {
    ops.push({
      id: 'donate_stock',
      title: 'Donate Appreciated Stock (Avoid Capital Gains)',
      description: 'Donating appreciated securities avoids capital gains AND gets a full fair-market-value deduction.',
      savings: null,
      action: 'Transfer appreciated stocks or funds directly to charity instead of selling and donating cash.',
      category: 'Charitable Giving',
      priority: 'medium',
    });
  }

  ops.push({
    id: 'tlh',
    title: 'Tax-Loss Harvesting',
    description: 'Sell investments at a loss to offset capital gains or up to $3,000/year of ordinary income.',
    savings: null,
    action: 'Review brokerage accounts before year-end for unrealized losses to realize.',
    category: 'Investments',
    priority: 'low',
  });

  if (profile.self_employed) {
    ops.push({
      id: 'se_health',
      title: 'Self-Employed Health Insurance Deduction',
      description: 'Self-employed taxpayers can deduct 100% of health insurance premiums for themselves and family.',
      savings: null,
      action: 'Claim the self-employed health insurance deduction on Schedule 1, Line 17.',
      category: 'Self-Employment',
      priority: 'high',
    });
    const sepMax = Math.min(grossIncome * 0.25, LIMITS.sep_max);
    if (sepMax > (profile.contrib_401k || 0)) {
      ops.push({
        id: 'sep_ira',
        title: 'SEP-IRA or Solo 401(k)',
        description: `You may shelter up to $${Math.floor(sepMax).toLocaleString()} of business income in a retirement account.`,
        savings: +(Math.max(0, sepMax - (profile.contrib_401k || 0)) * mr).toFixed(2),
        action: 'Open a SEP-IRA (simple setup) or Solo 401(k) (higher limits + Roth option).',
        category: 'Self-Employment',
        priority: 'high',
      });
    }
  }

  return ops;
}

// Routes
app.get('/api/income', (_, res) => res.json(db.prepare('SELECT * FROM income ORDER BY id DESC').all()));

app.post('/api/income', (req, res) => {
  const { label, amount, category = 'w2', tax_year = 2025 } = req.body;
  if (!label || amount == null || isNaN(+amount)) return res.status(400).json({ error: 'label and valid amount required' });
  const { lastInsertRowid } = db.prepare('INSERT INTO income (label,amount,category,tax_year) VALUES (?,?,?,?)').run(label, +amount, category, tax_year);
  res.json(db.prepare('SELECT * FROM income WHERE id=?').get(lastInsertRowid));
});

app.delete('/api/income/:id', (req, res) => { db.prepare('DELETE FROM income WHERE id=?').run(req.params.id); res.json({ ok: true }); });

app.get('/api/deductions', (_, res) => res.json(db.prepare('SELECT * FROM deductions ORDER BY id DESC').all()));

app.post('/api/deductions', (req, res) => {
  const { label, amount, category = 'other', tax_year = 2025 } = req.body;
  if (!label || amount == null || isNaN(+amount)) return res.status(400).json({ error: 'label and valid amount required' });
  const { lastInsertRowid } = db.prepare('INSERT INTO deductions (label,amount,category,tax_year) VALUES (?,?,?,?)').run(label, +amount, category, tax_year);
  res.json(db.prepare('SELECT * FROM deductions WHERE id=?').get(lastInsertRowid));
});

app.delete('/api/deductions/:id', (req, res) => { db.prepare('DELETE FROM deductions WHERE id=?').run(req.params.id); res.json({ ok: true }); });

app.get('/api/profile', (_, res) => res.json(db.prepare('SELECT * FROM profile WHERE id=1').get()));

app.put('/api/profile', (req, res) => {
  const { filing_status, age, state, contrib_401k, contrib_ira, contrib_hsa, has_hdhp, self_employed } = req.body;
  db.prepare('UPDATE profile SET filing_status=?,age=?,state=?,contrib_401k=?,contrib_ira=?,contrib_hsa=?,has_hdhp=?,self_employed=? WHERE id=1')
    .run(filing_status, +age, state, +contrib_401k, +contrib_ira, +contrib_hsa, has_hdhp ? 1 : 0, self_employed ? 1 : 0);
  res.json(db.prepare('SELECT * FROM profile WHERE id=1').get());
});

app.get('/api/summary', (_, res) => {
  const profile = db.prepare('SELECT * FROM profile WHERE id=1').get();
  const incomeRows = db.prepare('SELECT * FROM income').all();
  const dedRows = db.prepare('SELECT * FROM deductions').all();

  const grossIncome = incomeRows.reduce((s, r) => s + r.amount, 0);
  const totalItemized = dedRows.reduce((s, r) => s + r.amount, 0);
  const stdDed = getStdDed(profile.filing_status);
  const preTax = (profile.contrib_401k || 0) + (profile.contrib_hsa || 0);
  const agi = Math.max(0, grossIncome - preTax);
  const useItemized = totalItemized > stdDed;
  const dedUsed = useItemized ? totalItemized : stdDed;
  const taxable = Math.max(0, agi - dedUsed);
  const fedTax = calcTax(taxable, profile.filing_status);
  const effRate = grossIncome > 0 ? fedTax / grossIncome : 0;
  const mr = getMargRate(taxable, profile.filing_status);
  const brkdwn = getBracketBreakdown(taxable, profile.filing_status);
  const opps = buildOpportunities(grossIncome, profile, totalItemized, stdDed);
  const potentialSavings = opps.reduce((s, o) => s + (o.savings || 0), 0);
  const incByCat = incomeRows.reduce((a, r) => { a[r.category] = (a[r.category] || 0) + r.amount; return a; }, {});
  const dedByCat = dedRows.reduce((a, r) => { a[r.category] = (a[r.category] || 0) + r.amount; return a; }, {});

  res.json({ grossIncome, preTax, agi, totalItemized, stdDed, useItemized, dedUsed, taxable, fedTax, effRate, marginalRate: mr, brackets: brkdwn, opportunities: opps, potentialSavings, incByCat, dedByCat });
});

app.listen(PORT, () => console.log(`\n  Tax Savings App  →  http://localhost:${PORT}\n`));
