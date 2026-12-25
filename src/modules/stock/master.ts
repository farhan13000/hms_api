// Stock module, materials side (A22, spec M11): the shared item master with the materials fields, vendor KYC,
// GRNs against a purchase order (posted at once, with the quality check) and FEFO picks from any store.
// These write stock tables, so they live in the stock module; the materials and assets modules call them.
import { Prisma, type StockRejectReason } from '../../generated/prisma/client.js';
import { audit } from '../../lib/audit.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { toPaise } from '../../lib/money.js';
import { send as notify } from '../../lib/notify.js';
import { next } from '../../lib/numbering.js';
import { prisma, type Tx } from '../../lib/prisma.js';
import { dateIST, dbDateToString, stringToDbDate } from '../../lib/time.js';
import { getAppSetting } from '../settings/service.js';
import { fefoPick, grnLineTotals } from './rules.js';
import { batchStock, moveStock, type Meta } from './service.js';

const iso = (d: Date) => d.toISOString();
const day = (d: Date) => dbDateToString(d);
const n = (v: bigint) => toPaise(v);
const isUnique = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const itemNotFound = () => notFound('ITEM_NOT_FOUND', 'Item not found.');
const vendorNotFound = () => notFound('VENDOR_NOT_FOUND', 'Vendor not found.');

// ================================================================================================================
// Item master (materials view)
// ================================================================================================================

type ItemRow = Prisma.StockItemGetPayload<object>;
export const toMaterialItem = (i: ItemRow) => ({
  id: i.id,
  code: i.code,
  name: i.name,
  category: i.category,
  spec: i.spec,
  manufacturer: i.manufacturer,
  hsn: i.hsn,
  gstRateBp: i.gstRateBp,
  unit: i.unit,
  purchaseUnit: i.purchaseUnit,
  packSize: i.packSize,
  tracking: i.tracking,
  ved: i.ved,
  abc: i.abc,
  fsn: i.fsn,
  isConsignment: i.isConsignment,
  isCapital: i.isCapital,
  isBillable: i.isBillable,
  priceCap: i.priceCap === null ? null : n(i.priceCap),
  minShelfLifePct: i.minShelfLifePct,
  reorderLevel: i.reorderLevel,
  maxLevel: i.maxLevel,
  safetyStock: i.safetyStock,
  leadDays: i.leadDays,
  barcode: i.barcode,
  isActive: i.isActive,
  createdAt: iso(i.createdAt),
  updatedAt: iso(i.updatedAt),
});
export type MaterialItemView = ReturnType<typeof toMaterialItem>;

export type MaterialItemInput = {
  code?: string | undefined;
  name: string;
  category: Exclude<ItemRow['category'], 'DRUG'>;
  spec?: string | null | undefined;
  manufacturer?: string | null | undefined;
  hsn?: string | null | undefined;
  gstRateBp: number;
  unit: string;
  purchaseUnit?: string | null | undefined;
  packSize: number;
  tracking: ItemRow['tracking'];
  ved?: ItemRow['ved'] | undefined;
  abc?: ItemRow['abc'] | undefined;
  fsn?: ItemRow['fsn'] | undefined;
  isConsignment: boolean;
  isCapital: boolean;
  isBillable: boolean;
  priceCap?: number | null | undefined;
  minShelfLifePct?: number | null | undefined;
  reorderLevel: number;
  maxLevel: number;
  safetyStock: number;
  leadDays: number;
  barcode?: string | null | undefined;
};
export type MaterialItemChange = Partial<Omit<MaterialItemInput, 'code' | 'category'>> & {
  isActive?: boolean | undefined;
};

const CATEGORY_PREFIX: Record<MaterialItemInput['category'], string> = {
  SURGICAL: 'SUR',
  IMPLANT: 'IMP',
  REAGENT: 'REA',
  LINEN: 'LIN',
  HOUSEKEEPING: 'HKP',
  STATIONERY: 'STN',
  ENGINEERING: 'ENG',
  EQUIPMENT: 'EQP',
};

/**
 * Same name + spec + pack size in the same category is the same item (spec TC-01: DUPLICATE_ITEM). Drugs are left
 * to the pharmacy master (brands and manufacturers make "same name" a different product there).
 */
async function assertNotDuplicate(
  tx: Tx,
  i: { name: string; spec?: string | null | undefined; packSize: number; category: string },
  exceptId?: string,
) {
  if (i.category === 'DRUG') return;
  const spec = i.spec?.trim() ? i.spec.trim() : null;
  const twin = await tx.stockItem.findFirst({
    where: {
      id: exceptId ? { not: exceptId } : undefined,
      category: i.category as ItemRow['category'],
      name: { equals: i.name.trim(), mode: 'insensitive' },
      spec: spec ? { equals: spec, mode: 'insensitive' } : null,
      packSize: i.packSize,
      isActive: true,
    },
    select: { code: true },
  });
  if (twin)
    throw conflict('DUPLICATE_ITEM', `This item already exists as ${twin.code} (same name, spec and pack).`);
}

const itemData = (i: MaterialItemChange) => ({
  ...i,
  priceCap: i.priceCap === undefined ? undefined : i.priceCap === null ? null : BigInt(i.priceCap),
});

export async function createMaterialItem(input: MaterialItemInput, meta: Meta) {
  try {
    return await prisma.$transaction(async (tx) => {
      await assertNotDuplicate(tx, input);
      // ITM-SUR-00001: category prefix + the next number of that category (not gapless; codes are labels)
      const code =
        input.code?.trim().toUpperCase() ??
        `ITM-${CATEGORY_PREFIX[input.category]}-${String((await tx.stockItem.count({ where: { category: input.category } })) + 1).padStart(5, '0')}`;
      const row = await tx.stockItem.create({ data: { ...itemData(input), code, name: input.name.trim() } });
      const after = toMaterialItem(row);
      await audit(tx, { ...meta, action: 'create', entity: 'stock_item', entityId: row.id, after });
      return after;
    });
  } catch (err) {
    if (isUnique(err)) {
      const target = JSON.stringify((err as Prisma.PrismaClientKnownRequestError).meta ?? {});
      throw target.includes('barcode')
        ? conflict('BARCODE_EXISTS', 'Another item already has this barcode.')
        : conflict('CODE_EXISTS', 'Another item already has this code.');
    }
    throw err;
  }
}

export async function updateMaterialItem(id: string, input: MaterialItemChange, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.stockItem.findUnique({ where: { id } });
    if (!before) throw itemNotFound();
    if (input.name !== undefined || input.spec !== undefined || input.packSize !== undefined) {
      await assertNotDuplicate(
        tx,
        {
          name: input.name ?? before.name,
          spec: input.spec === undefined ? before.spec : input.spec,
          packSize: input.packSize ?? before.packSize,
          category: before.category,
        },
        id,
      );
    }
    const row = await tx.stockItem.update({ where: { id }, data: itemData(input) });
    const after = toMaterialItem(row);
    await audit(tx, {
      ...meta,
      action: 'update',
      entity: 'stock_item',
      entityId: id,
      before: toMaterialItem(before),
      after,
    });
    return after;
  });
}

export async function listMaterialItems(q: {
  category?: ItemRow['category'] | undefined;
  search?: string | undefined;
  active?: 'true' | 'false' | undefined;
  page: number;
  pageSize: number;
}) {
  const where: Prisma.StockItemWhereInput = {
    ...(q.category ? { category: q.category } : { category: { not: 'DRUG' } }),
    ...(q.active ? { isActive: q.active === 'true' } : {}),
    ...(q.search
      ? {
          OR: [
            { code: { contains: q.search, mode: 'insensitive' } },
            { name: { contains: q.search, mode: 'insensitive' } },
            { spec: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.stockItem.findMany({
      where,
      orderBy: { name: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.stockItem.count({ where }),
  ]);
  return { items: rows.map(toMaterialItem), total, page: q.page, pageSize: q.pageSize };
}

export async function getMaterialItem(id: string) {
  const row = await prisma.stockItem.findUnique({ where: { id } });
  if (!row) throw itemNotFound();
  return toMaterialItem(row);
}

export async function materialItemsByIds(ids: readonly string[], db: Tx = prisma) {
  if (!ids.length) return new Map<string, MaterialItemView>();
  const rows = await db.stockItem.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((r) => [r.id, toMaterialItem(r)]));
}

/** Items with a reorder level (materials reorder report): every category but drugs. */
export async function reorderItems(db: Tx = prisma) {
  const rows = await db.stockItem.findMany({
    where: { isActive: true, reorderLevel: { gt: 0 }, category: { not: 'DRUG' } },
    orderBy: { name: 'asc' },
  });
  return rows.map(toMaterialItem);
}

// ================================================================================================================
// Vendors (KYC)
// ================================================================================================================

export type Licence = { kind: string; number: string; validTo: string };
type VendorRow = Prisma.StockSupplierGetPayload<object>;
const licencesOf = (v: VendorRow) => (Array.isArray(v.licences) ? (v.licences as Licence[]) : []);
/** Only the last 4 digits of the account leave the API (the full number is for the payment file, later). */
const maskAccount = (a: string | null) =>
  a ? `${'X'.repeat(Math.max(0, a.length - 4))}${a.slice(-4)}` : null;

export const toVendor = (v: VendorRow) => ({
  id: v.id,
  code: v.code,
  name: v.name,
  gstin: v.gstin,
  gstStatus: v.gstStatus,
  gstCheckedAt: v.gstCheckedAt ? iso(v.gstCheckedAt) : null,
  pan: v.pan,
  msmeUdyam: v.msmeUdyam,
  msmeType: v.msmeType,
  msmeAgreementDays: v.msmeAgreementDays,
  bank: {
    accountNo: maskAccount(v.bankAccountNo),
    ifsc: v.bankIfsc,
    name: v.bankName,
    verified: v.bankVerified,
    verifiedAt: v.bankVerifiedAt ? iso(v.bankVerifiedAt) : null,
  },
  licences: licencesOf(v),
  drugLicenceNo: v.drugLicenceNo,
  paymentTermsDays: v.paymentTermsDays,
  contactName: v.contactName,
  phone: v.phone,
  email: v.email,
  address: v.address,
  status: v.status,
  blockedReason: v.blockedReason,
  isActive: v.isActive,
  createdAt: iso(v.createdAt),
});
export type VendorView = ReturnType<typeof toVendor>;

/** What the materials rules need to know about a vendor (compliance, MSME, terms). */
export const vendorKyc = (v: VendorRow) => ({
  id: v.id,
  name: v.name,
  status: v.status,
  gstin: v.gstin,
  gstStatus: v.gstStatus,
  pan: v.pan,
  bankVerified: v.bankVerified,
  licences: licencesOf(v),
  isMsme: !!v.msmeUdyam,
  msmeAgreementDays: v.msmeAgreementDays,
  paymentTermsDays: v.paymentTermsDays,
});
export type VendorKycView = ReturnType<typeof vendorKyc>;

export type VendorInput = {
  code?: string | undefined;
  name: string;
  gstin?: string | undefined;
  pan?: string | undefined;
  msmeUdyam?: string | undefined;
  msmeType?: VendorRow['msmeType'] | undefined;
  msmeAgreementDays?: number | undefined;
  bank?: { accountNo: string; ifsc: string; name: string } | undefined;
  licences: Licence[];
  drugLicenceNo?: string | undefined;
  paymentTermsDays: number;
  contactName?: string | undefined;
  phone?: string | undefined;
  email?: string | undefined;
  address?: string | undefined;
};
export type VendorChange = {
  name?: string | undefined;
  gstin?: string | null | undefined;
  pan?: string | null | undefined;
  msmeUdyam?: string | null | undefined;
  msmeType?: VendorRow['msmeType'] | undefined;
  msmeAgreementDays?: number | null | undefined;
  bank?: { accountNo: string; ifsc: string; name: string } | undefined;
  licences?: Licence[] | undefined;
  drugLicenceNo?: string | null | undefined;
  paymentTermsDays?: number | undefined;
  contactName?: string | null | undefined;
  phone?: string | null | undefined;
  email?: string | null | undefined;
  address?: string | null | undefined;
};

const bankData = (b: { accountNo: string; ifsc: string; name: string }) => ({
  bankAccountNo: b.accountNo,
  bankIfsc: b.ifsc.toUpperCase(),
  bankName: b.name,
  bankVerified: false,
  bankVerifiedAt: null,
  bankVerifiedById: null,
});

export async function listVendors(q: {
  status?: VendorRow['status'] | undefined;
  search?: string | undefined;
  page: number;
  pageSize: number;
}) {
  const where: Prisma.StockSupplierWhereInput = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.search
      ? {
          OR: [
            { name: { contains: q.search, mode: 'insensitive' } },
            { gstin: { contains: q.search, mode: 'insensitive' } },
            { code: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.stockSupplier.findMany({
      where,
      orderBy: { name: 'asc' },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.stockSupplier.count({ where }),
  ]);
  return { items: rows.map(toVendor), total, page: q.page, pageSize: q.pageSize };
}

export async function getVendor(id: string, db: Tx = prisma) {
  const row = await db.stockSupplier.findUnique({ where: { id } });
  if (!row) throw vendorNotFound();
  return toVendor(row);
}

export async function vendorsByIds(ids: readonly string[], db: Tx = prisma) {
  if (!ids.length) return new Map<string, VendorKycView>();
  const rows = await db.stockSupplier.findMany({ where: { id: { in: [...new Set(ids)] } } });
  return new Map(rows.map((r) => [r.id, vendorKyc(r)]));
}

/** A new vendor starts PENDING_KYC: no PO until the KYC is complete and the vendor is activated. */
export async function createVendor(input: VendorInput, meta: Meta) {
  const { bank, ...rest } = input;
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.stockSupplier.create({
        data: {
          ...rest,
          code: rest.code?.trim().toUpperCase(),
          gstin: rest.gstin?.toUpperCase(),
          pan: rest.pan?.toUpperCase(),
          licences: rest.licences,
          status: 'PENDING_KYC',
          ...(bank ? bankData(bank) : {}),
        },
      });
      const after = toVendor(row);
      await audit(tx, { ...meta, action: 'create', entity: 'stock_supplier', entityId: row.id, after });
      return after;
    });
  } catch (err) {
    if (isUnique(err)) throw conflict('CODE_EXISTS', 'Another vendor already has this code.');
    throw err;
  }
}

/**
 * Changes vendor details. A new GSTIN needs a new portal check; new bank details are unverified again and Finance
 * is told at once (spec BR-20: a changed account is the classic payment fraud).
 */
export async function updateVendor(id: string, input: VendorChange, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.stockSupplier.findUnique({ where: { id } });
    if (!before) throw vendorNotFound();
    const { bank, ...rest } = input;
    const bankChanged =
      !!bank && (bank.accountNo !== before.bankAccountNo || bank.ifsc.toUpperCase() !== before.bankIfsc);
    const gstinChanged = rest.gstin !== undefined && (rest.gstin?.toUpperCase() ?? null) !== before.gstin;
    const row = await tx.stockSupplier.update({
      where: { id },
      data: {
        ...rest,
        ...(rest.gstin !== undefined ? { gstin: rest.gstin?.toUpperCase() ?? null } : {}),
        ...(rest.pan !== undefined ? { pan: rest.pan?.toUpperCase() ?? null } : {}),
        ...(gstinChanged ? { gstStatus: 'UNVERIFIED', gstCheckedAt: null } : {}),
        ...(bank ? (bankChanged ? bankData(bank) : { bankName: bank.name }) : {}),
      },
    });
    const after = toVendor(row);
    await audit(tx, {
      ...meta,
      action: bankChanged ? 'bank_change' : 'update',
      entity: 'stock_supplier',
      entityId: id,
      before: toVendor(before),
      after,
    });
    if (bankChanged) {
      const mobiles = await getAppSetting('procurement.financeMobiles');
      for (const to of mobiles) {
        await notify(
          {
            channel: 'sms',
            to,
            template: 'materials.vendor_bank_changed',
            data: { vendor: row.name, account: maskAccount(row.bankAccountNo) },
          },
          tx,
        );
      }
    }
    return after;
  });
}

/** Records the GST portal answer for the vendor's GSTIN (typed in until the portal link arrives). A cancelled or
 *  suspended GSTIN blocks an active vendor (spec edge case "Vendor GSTIN cancelled"). */
export async function recordGstCheck(
  id: string,
  input: { status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED' },
  meta: Meta,
) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.stockSupplier.findUnique({ where: { id } });
    if (!before) throw vendorNotFound();
    if (!before.gstin) {
      throw unprocessable('VALIDATION_FAILED', 'The vendor has no GSTIN to check.', [
        { path: 'body.status', message: 'Add the GSTIN first' },
      ]);
    }
    const block = input.status !== 'ACTIVE' && before.status === 'ACTIVE';
    const row = await tx.stockSupplier.update({
      where: { id },
      data: {
        gstStatus: input.status,
        gstCheckedAt: new Date(),
        ...(block ? { status: 'BLOCKED', blockedReason: `GSTIN ${input.status.toLowerCase()}` } : {}),
      },
    });
    const after = toVendor(row);
    await audit(tx, {
      ...meta,
      action: 'gst_check',
      entity: 'stock_supplier',
      entityId: id,
      before: toVendor(before),
      after,
    });
    return after;
  });
}

/** Finance confirms the bank account (penny drop / cancelled cheque); someone else than who last changed it. */
export async function verifyVendorBank(id: string, meta: Meta) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.stockSupplier.findUnique({ where: { id } });
    if (!before) throw vendorNotFound();
    if (!before.bankAccountNo) {
      throw unprocessable('VALIDATION_FAILED', 'The vendor has no bank account to verify.', [
        { path: 'params.id', message: 'Add the bank details first' },
      ]);
    }
    const row = await tx.stockSupplier.update({
      where: { id },
      data: { bankVerified: true, bankVerifiedAt: new Date(), bankVerifiedById: meta.actorId },
    });
    const after = toVendor(row);
    await audit(tx, {
      ...meta,
      action: 'bank_verify',
      entity: 'stock_supplier',
      entityId: id,
      before: toVendor(before),
      after,
    });
    return after;
  });
}

/**
 * ACTIVE only with the KYC complete (`problems` from the materials rules is empty); BLOCKED with a reason;
 * PENDING_KYC back for a fresh check.
 */
export async function setVendorStatus(
  id: string,
  input: { status: VendorRow['status']; reason?: string | undefined },
  check: (v: VendorKycView) => string[],
  meta: Meta,
) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.stockSupplier.findUnique({ where: { id } });
    if (!before) throw vendorNotFound();
    if (input.status === 'ACTIVE') {
      const problems = check(vendorKyc(before));
      if (problems.length) {
        throw unprocessable('VENDOR_NOT_COMPLIANT', `KYC incomplete: ${problems.join('; ')}.`, [
          { path: 'body.status', message: problems.join('; ') },
        ]);
      }
    }
    if (input.status === 'BLOCKED' && !input.reason) {
      throw unprocessable('VALIDATION_FAILED', 'Say why the vendor is blocked.', [
        { path: 'body.reason', message: 'Required to block' },
      ]);
    }
    const row = await tx.stockSupplier.update({
      where: { id },
      data: {
        status: input.status,
        blockedReason: input.status === 'BLOCKED' ? input.reason! : null,
        isActive: input.status !== 'BLOCKED',
      },
    });
    const after = toVendor(row);
    await audit(tx, {
      ...meta,
      action: 'status',
      entity: 'stock_supplier',
      entityId: id,
      before: toVendor(before),
      after,
    });
    return after;
  });
}

// ================================================================================================================
// GRN against a purchase order (posted at once)
// ================================================================================================================

export type PoGrnLine = {
  poLineId: string;
  itemId: string;
  batchNo: string;
  expiry: string;
  mfgDate?: string | null | undefined;
  receivedQty: number;
  /** accepted units: go into stock */
  qty: number;
  rejectedQty: number;
  rejectReason?: StockRejectReason | null | undefined;
  rate: number;
  mrp: number;
  gstRateBp: number;
  serials: string[];
  qcNote?: string | null | undefined;
  shelfLifeOverride: boolean;
};

/**
 * Writes a FINAL GRN for a PO in the caller's transaction: batches (new ones created), one ledger PURCHASE per line
 * with accepted units, GRN no. from the shared GRN series. Rejected units never enter stock (spec F7).
 */
export async function postPoGrn(
  tx: Tx,
  g: {
    poId: string;
    supplierId: string;
    storeId: string;
    invoiceNo: string;
    invoiceDate: string;
    irn?: string | null | undefined;
    note?: string | null | undefined;
    lines: PoGrnLine[];
  },
  meta: Meta,
) {
  const accepted = g.lines.filter((l) => l.qty > 0);
  if (accepted.length) {
    await tx.stockBatch.createMany({
      data: accepted.map((l) => ({
        itemId: l.itemId,
        batchNo: l.batchNo,
        expiry: stringToDbDate(l.expiry),
        mrp: BigInt(l.mrp),
        purchaseRate: BigInt(l.rate),
        supplierId: g.supplierId,
      })),
      skipDuplicates: true,
    });
  }
  const batches = accepted.length
    ? await tx.stockBatch.findMany({
        where: { OR: accepted.map((l) => ({ itemId: l.itemId, batchNo: l.batchNo })) },
      })
    : [];
  const batchOf = new Map(batches.map((b) => [`${b.itemId}|${b.batchNo}`, b]));
  const totals = g.lines.map((l) => grnLineTotals(l));
  const now = new Date();
  const grnNo = await next(tx, 'GRN', now);
  let grn;
  try {
    grn = await tx.stockGrn.create({
      data: {
        grnNo,
        supplierId: g.supplierId,
        storeId: g.storeId,
        invoiceNo: g.invoiceNo,
        invoiceDate: stringToDbDate(g.invoiceDate),
        poId: g.poId,
        irn: g.irn ?? null,
        status: 'FINAL',
        taxable: BigInt(totals.reduce((s, t) => s + t.taxable, 0)),
        gst: BigInt(totals.reduce((s, t) => s + t.gst, 0)),
        total: BigInt(totals.reduce((s, t) => s + t.amount, 0)),
        note: g.note ?? null,
        createdById: meta.actorId,
        finalizedAt: now,
        finalizedById: meta.actorId,
      },
    });
  } catch (err) {
    if (isUnique(err)) {
      throw conflict(
        'INVOICE_ALREADY_ENTERED',
        `Invoice / challan ${g.invoiceNo} of this vendor is already on a GRN.`,
      );
    }
    throw err;
  }
  for (const [k, l] of g.lines.entries()) {
    const b = l.qty > 0 ? batchOf.get(`${l.itemId}|${l.batchNo}`) : undefined;
    if (b && day(b.expiry) !== l.expiry) {
      throw unprocessable(
        'BATCH_DETAILS_DIFFER',
        `Batch ${l.batchNo} is already in stock with expiry ${day(b.expiry)}.`,
        [{ path: `body.lines.${k}.batchNo`, message: 'Expiry differs from the stock' }],
      );
    }
    await tx.stockGrnLine.create({
      data: {
        grnId: grn.id,
        itemId: l.itemId,
        batchNo: l.batchNo,
        expiry: stringToDbDate(l.expiry),
        qty: l.qty,
        rate: BigInt(l.rate),
        mrp: BigInt(l.mrp),
        gstRateBp: l.gstRateBp,
        taxable: BigInt(totals[k]!.taxable),
        gst: BigInt(totals[k]!.gst),
        amount: BigInt(totals[k]!.amount),
        batchId: b?.id ?? null,
        sortOrder: k,
        poLineId: l.poLineId,
        receivedQty: l.receivedQty,
        rejectedQty: l.rejectedQty,
        rejectReason: l.rejectReason ?? null,
        mfgDate: l.mfgDate ? stringToDbDate(l.mfgDate) : null,
        serials: l.serials,
        qcNote: l.qcNote ?? null,
        shelfLifeOverride: l.shelfLifeOverride,
      },
    });
    if (b) {
      await moveStock(
        tx,
        {
          storeId: g.storeId,
          batchId: b.id,
          itemId: l.itemId,
          qty: l.qty,
          type: 'PURCHASE',
          refType: 'GRN',
          refId: grn.id,
          note: grnNo,
        },
        meta,
      );
    }
  }
  await audit(tx, {
    ...meta,
    action: 'create',
    entity: 'stock_grn',
    entityId: grn.id,
    after: { grnNo, poId: g.poId, lines: g.lines.length, total: n(grn.total) },
  });
  return { id: grn.id, grnNo, total: n(grn.total), at: iso(now) };
}

/** The GRNs of a purchase order, oldest first (PO view, invoice match). */
export async function grnsForPo(poId: string, db: Tx = prisma) {
  const rows = await db.stockGrn.findMany({
    where: { poId, status: 'FINAL' },
    include: { lines: { orderBy: { sortOrder: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((g) => ({
    id: g.id,
    grnNo: g.grnNo!,
    invoiceNo: g.invoiceNo,
    invoiceDate: day(g.invoiceDate),
    receivedOn: dateIST(g.finalizedAt ?? g.createdAt),
    total: n(g.total),
    lines: g.lines.map((l) => ({
      poLineId: l.poLineId,
      itemId: l.itemId,
      batchNo: l.batchNo,
      expiry: day(l.expiry),
      receivedQty: l.receivedQty ?? l.qty,
      acceptedQty: l.qty,
      rejectedQty: l.rejectedQty,
      rejectReason: l.rejectReason,
      serials: l.serials,
    })),
  }));
}

// ================================================================================================================
// Store stock for materials (indent issue, consumption, reorder)
// ================================================================================================================

/** FEFO from any store, skipping expired batches (materials issue / consumption). */
export async function storeFefo(db: Tx, storeId: string, itemId: string, qty: number) {
  const today = dateIST();
  return fefoPick(await batchStock(db, storeId, itemId), qty, (expiry) => expiry >= today);
}

/** Units on hand per item in one store. */
export async function storeQtyByItem(storeId: string, itemIds: readonly string[], db: Tx = prisma) {
  if (!itemIds.length) return new Map<string, number>();
  const rows = await db.stockBalance.groupBy({
    by: ['itemId'],
    where: { storeId, itemId: { in: [...itemIds] } },
    _sum: { qty: true },
  });
  return new Map(rows.map((r) => [r.itemId, r._sum.qty ?? 0]));
}

/** The latest GRN rate (per unit, before GST) of each item: PR estimates and the comparative statement. */
export async function lastPurchaseRates(itemIds: readonly string[], db: Tx = prisma) {
  if (!itemIds.length) return new Map<string, { rate: number; supplierId: string; on: string }>();
  const rows = await db.stockGrnLine.findMany({
    where: { itemId: { in: [...new Set(itemIds)] }, grn: { status: 'FINAL' }, qty: { gt: 0 } },
    include: { grn: { select: { supplierId: true, finalizedAt: true, createdAt: true } } },
    orderBy: { grn: { finalizedAt: 'desc' } },
  });
  const out = new Map<string, { rate: number; supplierId: string; on: string }>();
  for (const r of rows) {
    if (!out.has(r.itemId)) {
      out.set(r.itemId, {
        rate: n(r.rate),
        supplierId: r.grn.supplierId,
        on: dateIST(r.grn.finalizedAt ?? r.grn.createdAt),
      });
    }
  }
  return out;
}
