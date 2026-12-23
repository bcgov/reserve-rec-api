// Schema node: { type (one or an array), required, enum, min, fields, items }. Collects every issue, not just the first.
// Keys missing from `fields` are warnings, since the model is still evolving; an object without `fields` is not looked inside.

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  return typeOf(value) === type;
}

const join = (path, key) => (path ? `${path}.${key}` : key);

function walk(value, schema, path, issues) {
  const issue = (code, message) => issues.errors.push({ path, code, message });

  if (value === undefined) {
    if (schema.required) issue('required', `${path} is required`);
    return;
  }

  const types = [].concat(schema.type);
  if (!types.some((type) => matchesType(value, type))) {
    issue('type', `${path || 'value'} must be ${types.join(' or ')}, got ${typeOf(value)}`);
    return;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    issue('enum', `${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  }

  if (schema.min !== undefined && value < schema.min) {
    issue('min', `${path} must be at least ${schema.min}`);
  }

  if (schema.fields) {
    for (const [key, fieldSchema] of Object.entries(schema.fields)) {
      walk(value[key], fieldSchema, join(path, key), issues);
    }
    for (const key of Object.keys(value).filter((k) => !Object.hasOwn(schema.fields, k))) {
      const at = join(path, key);
      issues.warnings.push({ path: at, code: 'unknown', message: `${at} is not in the data model` });
    }
  }

  if (schema.items) {
    value.forEach((item, i) => walk(item, schema.items, `${path}[${i}]`, issues));
  }
}

// -> { errors: [{ path, code, message }], warnings: [...] }
function validateSchema(value, schema) {
  const issues = { errors: [], warnings: [] };
  walk(value, schema, '', issues);
  return issues;
}

module.exports = { validateSchema };
