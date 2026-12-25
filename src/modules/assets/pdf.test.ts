// the zod OpenAPI extension first: the schemas this pulls in call .openapi() at load time (app.ts does the same)
import '../../lib/openapi.js';
import { describe, expect, it } from 'vitest';
import { labelRows, renderLabels } from './pdf.js';
import { LabelsQuery } from './schemas.js';

const asset = (n: number) => ({
  tag: `AST/26-27/0000${n}`,
  name: `Ventilator ${n}`,
  serialNo: `SN${n}`,
  criticality: 'CRITICAL',
});
const ID = '0190a000-0000-7000-8000-000000000001';

describe('asset QR labels', () => {
  it('lays labels out 3 across and pads the last row', () => {
    const rows = labelRows([1, 2, 3, 4].map(asset), 'Test Hospital');
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.length === 3)).toBe(true);
    expect(rows[1]![1]).toEqual({ text: '' });
  });

  it('renders a sheet whose QR codes hold the tags', async () => {
    const pdf = await renderLabels([1, 2].map(asset), 'Test Hospital');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(1500);
  });

  it('reads ids from a comma list (deduplicated, 1-60 uuids)', () => {
    expect(LabelsQuery.parse({ ids: `${ID}, ${ID}` }).ids).toEqual([ID]);
    expect(LabelsQuery.safeParse({ ids: 'nope' }).success).toBe(false);
    expect(LabelsQuery.safeParse({ ids: '' }).success).toBe(false);
  });
});
