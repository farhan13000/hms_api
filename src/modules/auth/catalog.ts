// Roles and permissions shipped with HMS. The seed adds anything missing here to the database; it never
// removes mappings an admin has added. Codes are stable: the frontend (<Can permission="...">) and
// requirePermission('...') use them.
//
// NOTE: the actions and the default role mapping are a first version made before the module specs were
// filled in. Review them module by module when each spec arrives (PROGRESS.md open question).

export const ROLES = [
  ['ADMIN', 'Administrator'],
  ['RECEPTIONIST', 'Receptionist'],
  ['DOCTOR', 'Doctor'],
  ['NURSE', 'Nurse'],
  ['WARD_SISTER', 'Ward sister'],
  ['CASHIER', 'Cashier'],
  ['BILLING_EXECUTIVE', 'Billing executive'],
  ['INSURANCE_DESK', 'Insurance desk'],
  ['PHARMACIST', 'Pharmacist'],
  ['STORE_KEEPER', 'Store keeper'],
  ['PURCHASE_OFFICER', 'Purchase officer'],
  ['LAB_TECHNICIAN', 'Lab technician'],
  ['PATHOLOGIST', 'Pathologist'],
  ['RADIOGRAPHER', 'Radiographer'],
  ['RADIOLOGIST', 'Radiologist'],
  ['ER_DOCTOR', 'Emergency doctor'],
  ['OT_STAFF', 'OT staff'],
  ['ANAESTHETIST', 'Anaesthetist'],
  ['HR_EXECUTIVE', 'HR executive'],
  ['PAYROLL_OFFICER', 'Payroll officer'],
  ['BIOMEDICAL_ENGINEER', 'Biomedical engineer'],
  ['ACCOUNTS', 'Accounts'],
  ['MANAGEMENT', 'Management'],
  ['HOD', 'Head of department'],
] as const;

export type RoleCode = (typeof ROLES)[number][0];

/** ADMIN is allowed everything (requirePermission checks this), so it needs no mapping rows. */
export const SUPER_ROLE: RoleCode = 'ADMIN';

const P = (module: string, actions: Record<string, string>) =>
  Object.entries(actions).map(([action, description]) => ({
    code: `${module}.${action}`,
    module,
    description,
  }));

export const PERMISSIONS = [
  ...P('patient', {
    view: 'View patients',
    create: 'Register patients',
    edit: 'Edit patient details',
    merge: 'Merge duplicate patients',
    edit_sensitive: "Change a patient's name, gender or date of birth (with a reason)",
  }),
  ...P('opd', {
    view: 'View OPD appointments, visits and free slots',
    register: 'Book, reschedule, cancel and check in appointments; register walk-in visits',
    'token.manage': 'Close the OPD day (left-over bookings and waiting visits become no-shows)',
    'queue.view': 'View doctor queues',
    'queue.call': 'Call the next patient in a doctor queue',
    consult: 'Start and complete OPD consultations',
    'schedule.manage': 'Manage doctor OPD schedules, leave and extra sessions',
    'display.manage': 'Manage waiting-area token display devices',
  }),
  ...P('ipd', {
    view: 'View admissions, the bed board, requests, transfers and passes',
    admit: 'Admit patients to a bed (and cancel an admission made in error)',
    transfer: 'Request bed / ward transfers and complete them',
    discharge: 'Discharge patients (normal, referred, LAMA / DAMA, expired)',
    'bed.manage': 'Block and unblock beds',
    'master.manage': 'Manage wards, rooms and beds',
    'request.create': 'Raise admission requests and reserve beds for them',
    'bed.status': 'Start and finish bed cleaning',
    'transfer.accept': 'Accept a transfer into the receiving ward',
    'transfer.override': 'Complete a transfer the receiving ward has not accepted (with a reason)',
    'discharge.advise': 'Advise discharge and set the expected discharge date',
    'discharge.clear': 'Clear discharge checklist items (summary, nursing, pharmacy, reports, billing, TPA)',
    'edd.update': 'Change the expected discharge date',
    'pass.manage': 'Issue and revoke attendant passes; scan passes at the gate',
    'gender.override': 'Admit into a ward whose gender rule does not match (with a reason)',
  }),
  ...P('emr', {
    view: 'View medical records',
    write: 'Write clinical notes',
    prescribe: 'Write prescriptions',
    sign: 'Sign clinical documents (own visits)',
    'sign.any': "Sign another doctor's notes and prescriptions",
    'death.approve': 'Approve a death certificate (MCCD) written by someone else',
  }),
  ...P('nursing', {
    view: 'View nursing records',
    'vitals.record': 'Record vitals',
    'mar.administer': 'Record medication administration',
    'notes.write': 'Write nursing notes',
  }),
  ...P('pharmacy', {
    view: 'View pharmacy sales',
    sell: 'Sell medicines',
    return: 'Take medicine returns',
    discount: 'Give pharmacy discounts',
    'ip.view': 'View the inpatient pharmacy worklist, issues, indents, returns and stores',
    'ip.verify': 'Verify inpatient medication orders or query the doctor',
    'ip.dispense':
      'Pick, check, dispatch and resolve inpatient issues, indents and transfers; run the cart fill',
    'indent.create': 'Raise ward indents (floor stock, crash cart) and set par levels',
    'indent.receive': 'Receive pharmacy deliveries on the ward',
    'ward.use': 'Record medicines given from ward floor stock',
    'return.request': 'Send unused medicines back to the pharmacy',
    'store.manage': 'Manage pharmacy stores (ward floor stock, satellites)',
    'register.view': 'View the controlled drug registers (H1, X, NDPS)',
  }),
  ...P('stock', {
    view: 'View stock',
    master: 'Manage items (drugs) and suppliers',
    receive: 'Receive stock',
    adjust: 'Adjust stock',
    transfer: 'Transfer stock between stores',
    audit: 'Run stock audits',
  }),
  ...P('billing', {
    view: 'View bills',
    create: 'Create bills',
    collect: 'Collect payments',
    discount: 'Give bill discounts',
    'discount.approve': "Approve discounts above the requester's limit",
    cancel: 'Cancel bills',
    refund: 'Request and approve refunds',
    'shift.approve': 'Approve cashier shifts closed with a difference',
    'ip.view': 'View inpatient accounts, running and interim bills',
    'ip.deposit': 'Take inpatient deposits',
    'ip.finalise': 'Make and finalise inpatient bills, refund deposit excess, clear billing for discharge',
    'ip.reopen': 'Reopen a finalised inpatient account (cancels its bills with credit notes)',
    'credit.approve': "Approve a company bill above the company's credit limit",
    'tariff.manage': 'Manage inpatient tariffs',
    'package.manage': 'Manage treatment packages',
    'corporate.manage': 'Manage companies billed on credit',
  }),
  ...P('insurance', {
    view: 'View insurance cases',
    preauth: 'Send pre-authorisations',
    'claim.manage': 'Manage claims',
  }),
  ...P('lab', {
    view: 'View lab orders',
    order: 'Order lab tests',
    'sample.collect': 'Collect samples',
    'result.enter': 'Enter results',
    'result.verify': 'Verify and release results',
  }),
  ...P('radiology', {
    view: 'View radiology orders',
    order: 'Order imaging',
    'report.write': 'Write reports',
    'report.verify': 'Verify reports',
  }),
  ...P('er', {
    view: 'View emergency cases',
    register: 'Register emergency cases',
    triage: 'Triage patients',
  }),
  ...P('ot', { view: 'View OT schedule', schedule: 'Schedule surgeries', 'notes.write': 'Write OT notes' }),
  ...P('icu', { view: 'View ICU charts', 'chart.write': 'Write ICU charts' }),
  ...P('procurement', {
    view: 'View procurement',
    'indent.create': 'Raise indents',
    'po.create': 'Create purchase orders',
    'po.approve': 'Approve purchase orders',
    'grn.create': 'Record goods received',
  }),
  ...P('assets', { view: 'View assets', manage: 'Manage assets', maintenance: 'Record maintenance' }),
  ...P('hr', {
    view: 'View staff records',
    'employee.manage': 'Manage employees',
    'attendance.manage': 'Manage attendance',
    'leave.approve': 'Approve leave',
  }),
  ...P('payroll', { view: 'View payroll', run: 'Run payroll', approve: 'Approve payroll' }),
  ...P('reports', {
    view: 'View reports',
    finance: 'View financial reports',
    clinical: 'View clinical reports',
    export: 'Export reports',
  }),
  ...P('abdm', { view: 'View ABDM records', link: 'Link ABHA records', 'consent.manage': 'Manage consents' }),
  ...P('admin', {
    'users.view': 'View users and roles',
    'users.manage': 'Create and change users',
    'roles.manage': 'Change role permissions',
    'settings.manage': 'Change settings',
    'masters.view': 'View master data (departments, doctors, rate list)',
    'masters.manage': 'Manage master data',
    'audit.view': 'View the audit log',
  }),
];

const DOCTOR = [
  'patient.view',
  'opd.view',
  'opd.queue.view',
  'opd.queue.call',
  'opd.consult',
  'ipd.view',
  'ipd.request.create',
  'ipd.discharge.advise',
  'ipd.discharge.clear',
  'ipd.edd.update',
  'ipd.transfer',
  'ipd.transfer.accept',
  // not emr.sign.any: a doctor signs only the notes and prescriptions of their own visits (A09)
  'emr.view',
  'emr.write',
  'emr.prescribe',
  'emr.sign',
  'nursing.view',
  'lab.view',
  'lab.order',
  'radiology.view',
  'radiology.order',
  'er.view',
  'ot.view',
  'icu.view',
  'reports.clinical',
];
const NURSE = [
  'patient.view',
  'opd.view',
  'opd.queue.view',
  'opd.queue.call',
  'ipd.view',
  'emr.view',
  'nursing.*',
  'lab.view',
  'lab.sample.collect',
  'er.view',
  'er.triage',
  'icu.view',
  'icu.chart.write',
  // inpatient pharmacy (A13): see deliveries for the ward, receive them, record floor-stock use, send returns
  'pharmacy.ip.view',
  'pharmacy.indent.receive',
  'pharmacy.ward.use',
  'pharmacy.return.request',
];

/** Default permissions per role; "module.*" means every permission of that module. */
export const DEFAULT_ROLE_PERMISSIONS: Record<Exclude<RoleCode, 'ADMIN'>, string[]> = {
  RECEPTIONIST: [
    'patient.view',
    'patient.create',
    'patient.edit',
    // not opd.queue.call / opd.consult / opd.schedule.manage: front office books and checks in, the doctor's
    // side runs the queue, schedules are set by the administrator (A06)
    'opd.view',
    'opd.register',
    'opd.token.manage',
    'opd.queue.view',
    'ipd.view',
    'ipd.admit',
    'ipd.request.create',
    'ipd.pass.manage',
    'billing.view',
    'er.view',
    'er.register',
    'abdm.view',
    'abdm.link',
  ],
  DOCTOR,
  NURSE,
  // the ward sister runs the ward: allocates beds (with the gender-rule override, BR-06), transfers in and out,
  // passes, clearances and the discharge itself (A11)
  WARD_SISTER: [
    ...NURSE,
    'ipd.admit',
    'ipd.transfer',
    'ipd.transfer.accept',
    'ipd.bed.manage',
    'ipd.bed.status',
    'ipd.discharge',
    'ipd.discharge.clear',
    'ipd.pass.manage',
    'ipd.gender.override',
    'stock.view',
    'procurement.indent.create',
    'pharmacy.indent.create',
  ],
  // billing.ip.view + billing.ip.deposit: the cashier takes inpatient deposits (A14)
  CASHIER: [
    'patient.view',
    'opd.view',
    'billing.view',
    'billing.create',
    'billing.collect',
    'billing.ip.view',
    'billing.ip.deposit',
    'pharmacy.view',
  ],
  BILLING_EXECUTIVE: [
    'patient.view',
    'ipd.view',
    'ipd.discharge.clear',
    'billing.view',
    'billing.create',
    'billing.collect',
    'billing.discount',
    'billing.discount.approve',
    'billing.cancel',
    'billing.ip.view',
    'billing.ip.deposit',
    'billing.ip.finalise',
    'billing.package.manage',
    'insurance.view',
    'reports.view',
    'reports.finance',
  ],
  INSURANCE_DESK: [
    'patient.view',
    'ipd.view',
    'ipd.discharge.clear',
    'billing.view',
    'billing.ip.view',
    'insurance.*',
  ],
  // billing.view + billing.collect: the pharmacist takes payment for a sale at the pharmacy counter (A08)
  PHARMACIST: [
    'patient.view',
    'emr.view',
    'ipd.view',
    'ipd.discharge.clear',
    'pharmacy.*',
    'stock.view',
    'stock.master',
    'stock.receive',
    'stock.transfer',
    'billing.view',
    'billing.collect',
  ],
  STORE_KEEPER: ['stock.*', 'procurement.view', 'procurement.indent.create', 'procurement.grn.create'],
  PURCHASE_OFFICER: ['procurement.*', 'stock.view', 'assets.view'],
  LAB_TECHNICIAN: ['patient.view', 'lab.view', 'lab.sample.collect', 'lab.result.enter'],
  PATHOLOGIST: ['patient.view', 'emr.view', 'lab.*'],
  RADIOGRAPHER: ['patient.view', 'radiology.view'],
  RADIOLOGIST: ['patient.view', 'emr.view', 'radiology.*'],
  ER_DOCTOR: [...DOCTOR, 'er.*'],
  OT_STAFF: ['patient.view', 'ot.view', 'ot.notes.write', 'stock.view'],
  ANAESTHETIST: ['patient.view', 'emr.view', 'emr.write', 'ot.*', 'icu.view'],
  HR_EXECUTIVE: ['hr.*'],
  PAYROLL_OFFICER: ['hr.view', 'payroll.view', 'payroll.run'],
  BIOMEDICAL_ENGINEER: ['assets.*'],
  ACCOUNTS: [
    'billing.view',
    'billing.discount.approve',
    'billing.refund',
    'billing.shift.approve',
    'billing.ip.view',
    'billing.ip.finalise',
    'billing.ip.reopen',
    'billing.credit.approve',
    'billing.tariff.manage',
    'billing.package.manage',
    'billing.corporate.manage',
    'reports.view',
    'reports.finance',
    'reports.export',
    'payroll.view',
    'payroll.approve',
    'procurement.view',
    'admin.masters.view',
  ],
  MANAGEMENT: [
    'patient.view',
    'billing.view',
    'billing.discount.approve',
    'billing.ip.view',
    'billing.credit.approve',
    'reports.*',
    'admin.audit.view',
    'admin.masters.view',
  ],
  // emr.death.approve: the head of department approves a death certificate written by a doctor of the unit (A12)
  HOD: [
    'patient.view',
    'emr.view',
    'emr.death.approve',
    'reports.view',
    'reports.clinical',
    'hr.leave.approve',
  ],
};

/** Expands "module.*" against the catalog; throws on a code that does not exist (catches typos). */
export function expandPermissions(patterns: readonly string[]): string[] {
  const all = PERMISSIONS.map((p) => p.code);
  const out = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1);
      const matches = all.filter((c) => c.startsWith(prefix));
      if (!matches.length) throw new Error(`no permissions match "${pattern}"`);
      matches.forEach((m) => out.add(m));
    } else {
      if (!all.includes(pattern)) throw new Error(`unknown permission "${pattern}"`);
      out.add(pattern);
    }
  }
  return [...out].sort();
}
