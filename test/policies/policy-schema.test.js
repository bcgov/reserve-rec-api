'use strict';

const { validateSchema } = require('../../src/handlers/policies/validators/schema');

const WINDOWS = {
  type: 'object',
  fields: {
    name: { type: 'string', required: true },
    temporalWindows: {
      type: 'array',
      items: {
        type: 'object',
        fields: {
          open: { type: 'object', fields: { anchorRef: { type: 'string', enum: ['productDate', 'now'] } } },
          days: { type: 'integer', min: 0 },
        },
      },
    },
    rules: { type: 'object' },
  },
};

const codesAt = (issues) => issues.map(({ path, code }) => `${path}:${code}`);

describe('validateSchema', () => {
  it('collects every error in one pass, with the path to each', () => {
    const { errors } = validateSchema({
      temporalWindows: [
        { open: { anchorRef: 'now' }, days: 1 },
        { open: { anchorRef: 'tomorrow' }, days: 1.5 },
        { open: 'productDate', days: -1 },
      ],
    }, WINDOWS);

    expect(codesAt(errors)).toEqual([
      'name:required',
      'temporalWindows[1].open.anchorRef:enum',
      'temporalWindows[1].days:type',
      'temporalWindows[2].open:type',
      'temporalWindows[2].days:min',
    ]);
  });

  it('reports a field outside the model as a warning, not an error', () => {
    const { errors, warnings } = validateSchema({ name: 'x', colour: 'red', temporalWindows: [{ extra: 1 }] }, WINDOWS);

    expect(errors).toEqual([]);
    expect(codesAt(warnings)).toEqual(['temporalWindows[0].extra:unknown', 'colour:unknown']);
  });

  it('leaves the contents of an object without declared fields unchecked', () => {
    expect(validateSchema({ name: 'x', rules: { anything: [1, 2] } }, WINDOWS)).toEqual({ errors: [], warnings: [] });
  });

  it('accepts any of several allowed types', () => {
    const schema = { type: 'object', fields: { id: { type: ['string', 'number'] } } };

    expect(validateSchema({ id: 7 }, schema).errors).toEqual([]);
    expect(validateSchema({ id: '7' }, schema).errors).toEqual([]);
    expect(validateSchema({ id: true }, schema).errors).toEqual([
      { path: 'id', code: 'type', message: 'id must be string or number, got boolean' },
    ]);
  });

  it('treats null as a wrong type rather than a missing field', () => {
    expect(codesAt(validateSchema({ name: null }, WINDOWS).errors)).toEqual(['name:type']);
  });
});
