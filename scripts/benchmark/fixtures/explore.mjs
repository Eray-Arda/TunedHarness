// Two made-up projects for explorer tasks. Their documentation is partly out of date on purpose:
// the questions ask what the code does.
export const PARCEL_FILES = {
  "README.md": `# parcel-quotes

Quotes shipping prices for parcels.

- Carrier calls time out after 30 seconds and are retried 3 times.
- Quotes are cached for one hour.
- Settings come from \`config/defaults.mjs\`; environment variables starting with PARCEL_ override them.
- Parcels heavier than 30 kg are rejected.
`,
  "config/defaults.mjs": `export default {
  carrierTimeoutMs: 30_000,
  retries: 3,
  cacheTtlSeconds: 3600,
  maxWeightKg: 30,
  currency: "EUR",
  fuelSurchargePercent: 4,
};
`,
  "config/regions/north.mjs": `export default { fuelSurchargePercent: 7, maxWeightKg: 25 };
`,
  "config/regions/south.mjs": `export default { fuelSurchargePercent: 5 };
`,
  "src/settings.mjs": `import defaults from "../config/defaults.mjs";
import north from "../config/regions/north.mjs";
import south from "../config/regions/south.mjs";

const REGIONS = { north, south };
const NUMERIC = new Set(["carrierTimeoutMs", "retries", "cacheTtlSeconds", "maxWeightKg"]);

export function loadSettings(region, env = process.env) {
  const fromEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("PARCEL_")) continue;
    const key = name.slice(7).toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    fromEnv[key] = NUMERIC.has(key) ? Number(value) : value;
  }
  return { ...defaults, ...fromEnv, ...(REGIONS[region] ?? {}) };
}
`,
  "src/http.mjs": `const HARD_LIMIT_MS = 12_000;

export async function callCarrier(carrier, payload, settings) {
  const timeout = Math.min(settings.carrierTimeoutMs, carrier.timeoutMs ?? HARD_LIMIT_MS, HARD_LIMIT_MS);
  let lastError;
  for (let attempt = 1; attempt <= settings.retries; attempt++) {
    try {
      return await carrier.send(payload, { timeout });
    } catch (error) {
      lastError = error;
      if (error.status >= 400 && error.status < 500 && error.status !== 429) throw error;
      await new Promise((r) => setTimeout(r, 200 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}
`,
  "src/cache.mjs": `const entries = new Map();

export function cacheKey(request) {
  return [request.region, request.carrier, Math.ceil(request.weightKg), request.postcode.slice(0, 3)].join("|");
}

export function read(key, now = Date.now()) {
  const hit = entries.get(key);
  if (!hit || hit.until <= now) return undefined;
  return hit.value;
}

export function write(key, value, ttlSeconds, now = Date.now()) {
  const ttl = value.estimated ? Math.min(ttlSeconds, 300) : ttlSeconds;
  entries.set(key, { value, until: now + ttl * 1000 });
}
`,
  "src/surcharge.mjs": `export function withFuel(cents, settings) {
  return cents + Math.round((cents * settings.fuelSurchargePercent) / 100);
}

/** Old per-region rule. */
export function regionalSurcharge(cents, region) {
  return region === "north" ? cents + 250 : cents;
}
`,
  "src/carriers/index.mjs": `import swift from "./swift.mjs";
import heron from "./heron.mjs";

const byName = new Map([swift, heron].map((c) => [c.name, c]));
export const carrier = (name) => byName.get(name) ?? heron;
`,
  "src/carriers/swift.mjs": `export default {
  name: "swift",
  timeoutMs: 8_000,
  async send(payload, { timeout }) {
    return globalThis.swiftClient.quote(payload, timeout);
  },
};
`,
  "src/carriers/heron.mjs": `export default {
  name: "heron",
  async send(payload, { timeout }) {
    return globalThis.heronClient.quote(payload, timeout);
  },
};
`,
  "src/quote.mjs": `import { cacheKey, read, write } from "./cache.mjs";
import { carrier } from "./carriers/index.mjs";
import { callCarrier } from "./http.mjs";
import { loadSettings } from "./settings.mjs";
import { withFuel } from "./surcharge.mjs";

export async function quote(request, env = process.env) {
  const settings = loadSettings(request.region, env);
  if (request.weightKg > settings.maxWeightKg) return { ok: false, reason: "too_heavy" };
  const key = cacheKey(request);
  const cached = read(key);
  if (cached) return { ok: true, ...cached, cached: true };
  let answer;
  try {
    answer = await callCarrier(carrier(request.carrier), request, settings);
  } catch {
    const cents = Math.round(900 + 110 * request.weightKg);
    answer = { cents, estimated: true };
  }
  const value = { cents: withFuel(answer.cents, settings), currency: settings.currency, estimated: answer.estimated === true };
  write(key, value, settings.cacheTtlSeconds);
  return { ok: true, ...value, cached: false };
}
`,
};

export const RELAY_FILES = {
  "README.md": `# event-relay

Receives events, passes them through a chain of steps and stores them.

Steps run in this order: validate, enrich, dedupe, route. Failed events go to the dead-letter queue after 5 attempts.
`,
  "src/main.mjs": `import { createBus } from "./bus.mjs";
import { registerSteps } from "./steps/register.mjs";
import { createStore } from "./store.mjs";

export function createRelay(options = {}) {
  const store = createStore(options);
  const bus = createBus({ onDead: (event, error) => store.dead(event, error) });
  registerSteps(bus, { store, ...options });
  return { publish: (event) => bus.publish(event), store };
}
`,
  "src/bus.mjs": `const MAX_ATTEMPTS = 3;

export function createBus({ onDead }) {
  const steps = [];
  return {
    use(name, fn, { priority = 50 } = {}) {
      steps.push({ name, fn, priority });
      steps.sort((a, b) => b.priority - a.priority);
    },
    async publish(event) {
      let current = { ...event };
      for (const step of steps) {
        let result;
        for (let attempt = 1; ; attempt++) {
          try {
            result = await step.fn(current);
            break;
          } catch (error) {
            if (error.permanent || attempt >= MAX_ATTEMPTS) {
              onDead(current, error);
              return { status: "dead", step: step.name };
            }
          }
        }
        if (result === null) return { status: "dropped", step: step.name };
        current = result ?? current;
      }
      return { status: "ok", event: current };
    },
  };
}
`,
  "src/steps/register.mjs": `import { validate } from "./validate.mjs";
import { enrich } from "./enrich.mjs";
import { dedupe } from "./dedupe.mjs";
import { route } from "./route.mjs";
import { audit } from "./audit.mjs";

export function registerSteps(bus, context) {
  bus.use("validate", validate(context), { priority: 90 });
  bus.use("enrich", enrich(context));
  bus.use("dedupe", dedupe(context), { priority: 80 });
  bus.use("route", route(context), { priority: 10 });
  if (context.audit) bus.use("audit", audit(context), { priority: 85 });
}
`,
  "src/steps/validate.mjs": `export const validate = () => (event) => {
  if (typeof event.type !== "string" || !event.id) {
    const error = new Error("invalid event");
    error.permanent = true;
    throw error;
  }
  return { ...event, type: event.type.toLowerCase() };
};
`,
  "src/steps/enrich.mjs": `export const enrich = ({ clock = Date.now }) => (event) => ({
  ...event,
  receivedAt: clock(),
  tenant: event.tenant ?? event.type.split(".")[0],
});
`,
  "src/steps/dedupe.mjs": `const WINDOW_MS = 10 * 60 * 1000;

export const dedupe = ({ clock = Date.now }) => {
  const seen = new Map();
  return (event) => {
    const now = clock();
    for (const [key, at] of seen) if (now - at > WINDOW_MS) seen.delete(key);
    const key = \`\${event.type}:\${event.id}\`;
    if (seen.has(key)) return null;
    seen.set(key, now);
    return event;
  };
};
`,
  "src/steps/audit.mjs": `export const audit = ({ store }) => (event) => {
  store.audit(event.id);
};
`,
  "src/steps/route.mjs": `const TABLE = [
  [/^billing\\./, "ledger"],
  [/^user\\.deleted$/, "erasure"],
  [/^user\\./, "accounts"],
];

export const route = ({ store, fallback = "misc" }) => (event) => {
  const match = TABLE.find(([pattern]) => pattern.test(event.type));
  store.save(match ? match[1] : fallback, event);
};
`,
  "src/store.mjs": `export function createStore({ maxDead = 500 } = {}) {
  const topics = new Map();
  const deadLetters = [];
  const audited = [];
  return {
    save(topic, event) {
      if (!topics.has(topic)) topics.set(topic, []);
      topics.get(topic).push(event);
    },
    audit(id) { audited.push(id); },
    dead(event, error) {
      deadLetters.push({ event, message: error.message });
      if (deadLetters.length > maxDead) deadLetters.shift();
    },
    topics, deadLetters, audited,
  };
}
`,
};
