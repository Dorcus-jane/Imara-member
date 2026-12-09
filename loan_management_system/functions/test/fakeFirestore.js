/* eslint-disable require-jsdoc */
// In-memory stand-in for the parts of Firestore that ussd.js uses. It keeps
// the rules that matter for correctness: transactions read before they write,
// conflicting transactions retry, create() fails on an existing document and
// undefined field values are rejected.
const DELETE = Symbol("FieldValue.delete");
const SERVER_TIMESTAMP = Symbol("FieldValue.serverTimestamp");

class FakeTimestamp {
  constructor(millis) {
    this.millis = millis;
  }
  toMillis() {
    return this.millis;
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function copy(value) {
  if (Array.isArray(value)) {
    return value.map(copy);
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, copy(item)]));
  }
  return value;
}

function createFakeFirestore() {
  let tables = new Map();
  let version = 0;
  const table = (name) => {
    if (!tables.has(name)) {
      tables.set(name, new Map());
    }
    return tables.get(name);
  };

  function write(collection, id, data, merge) {
    const existing = table(collection).get(id);
    const next = merge && existing ? {...existing.data} : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) {
        throw new Error(`Cannot write undefined to ${collection}/${id}.${key}`);
      }
      if (value === DELETE) {
        if (!merge) {
          throw new Error("FieldValue.delete() needs merge or update");
        }
        delete next[key];
      } else if (value === SERVER_TIMESTAMP) {
        next[key] = new FakeTimestamp(Date.now());
      } else {
        next[key] = copy(value);
      }
    }
    table(collection).set(id, {data: next, version: ++version});
  }

  function snapshot(ref) {
    const entry = table(ref.collection).get(ref.id);
    return {
      id: ref.id,
      ref,
      exists: Boolean(entry),
      data: () => (entry ? copy(entry.data) : undefined),
    };
  }

  function docRef(collection, id) {
    const ref = {
      collection,
      id,
      async get() {
        await tick();
        return snapshot(ref);
      },
      async set(data, options = {}) {
        await tick();
        write(collection, id, data, Boolean(options.merge));
      },
      async update(data) {
        await tick();
        if (!table(collection).has(id)) {
          throw new Error(`NOT_FOUND: ${collection}/${id}`);
        }
        write(collection, id, data, true);
      },
      async create(data) {
        await tick();
        if (table(collection).has(id)) {
          throw new Error(`ALREADY_EXISTS: ${collection}/${id}`);
        }
        write(collection, id, data, false);
      },
      async delete() {
        await tick();
        table(collection).delete(id);
        version += 1;
      },
    };
    return ref;
  }

  function query(collection, filters = [], max = Infinity) {
    const matches = () => [...table(collection).entries()]
        .filter(([, entry]) => filters.every(([field, op, value]) => {
          const actual = entry.data[field];
          return op === "in" ? value.includes(actual) : actual === value;
        }))
        .slice(0, max);
    return {
      isQuery: true,
      where(field, op, value) {
        if (!["==", "in"].includes(op)) {
          throw new Error(`Unsupported operator ${op}`);
        }
        if (op === "in" && (!Array.isArray(value) || !value.length ||
            value.length > 30)) {
          throw new Error("'in' needs 1 to 30 values");
        }
        return query(collection, [...filters, [field, op, value]], max);
      },
      limit(count) {
        return query(collection, filters, count);
      },
      signature() {
        return matches().map(([id, entry]) => `${id}@${entry.version}`)
            .join(",");
      },
      async get() {
        await tick();
        const docs = matches().map(([id]) => snapshot(docRef(collection, id)));
        return {docs, size: docs.length, empty: docs.length === 0};
      },
    };
  }

  const db = {
    collection(name) {
      const base = query(name);
      return {...base, doc: (id) => docRef(name, id)};
    },
    async runTransaction(callback) {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const reads = [];
        const writes = [];
        const transaction = {
          async get(target) {
            if (writes.length) {
              throw new Error("Transactions must read before they write");
            }
            if (target.isQuery) {
              reads.push({check: target.signature, seen: target.signature()});
              return target.get();
            }
            const versionOf = () => {
              const entry = table(target.collection).get(target.id);
              return entry ? entry.version : 0;
            };
            reads.push({check: versionOf, seen: versionOf()});
            return target.get();
          },
          set(ref, data, options = {}) {
            const merge = Boolean(options.merge);
            writes.push({type: "set", ref, data, merge});
            return transaction;
          },
          update(ref, data) {
            writes.push({type: "update", ref, data});
            return transaction;
          },
          create(ref, data) {
            writes.push({type: "create", ref, data});
            return transaction;
          },
        };

        const result = await callback(transaction);
        if (reads.some((read) => read.check() !== read.seen)) {
          continue; // Another transaction changed what we read: retry.
        }
        for (const item of writes) {
          const exists = table(item.ref.collection).has(item.ref.id);
          if (item.type === "create" && exists) {
            throw new Error(`ALREADY_EXISTS: ${item.ref.id}`);
          }
          if (item.type === "update" && !exists) {
            throw new Error(`NOT_FOUND: ${item.ref.id}`);
          }
        }
        for (const item of writes) {
          write(item.ref.collection, item.ref.id, item.data,
              item.type === "update" || item.merge);
        }
        return result;
      }
      throw new Error("ABORTED: transaction retried too many times");
    },
  };

  return {
    db,
    // Stand-ins for require("firebase-admin/app") and
    // require("firebase-admin/firestore").
    appModule: {getApps: () => [], initializeApp() {}},
    firestoreModule: {
      getFirestore: () => db,
      FieldValue: {
        delete: () => DELETE,
        serverTimestamp: () => SERVER_TIMESTAMP,
      },
      Timestamp: {fromMillis: (millis) => new FakeTimestamp(millis)},
    },
    reset() {
      tables = new Map();
    },
    seed(collection, id, data) {
      write(collection, id, data, false);
    },
    get(collection, id) {
      const entry = table(collection).get(id);
      return entry ? copy(entry.data) : undefined;
    },
    all(collection) {
      return [...table(collection).entries()]
          .map(([id, entry]) => ({id, ...copy(entry.data)}));
    },
    timestamp: (millis) => new FakeTimestamp(millis),
  };
}

module.exports = {createFakeFirestore};
