import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bodyOf } from '../../test/make-app.js';
import { app } from '../app.js';

type Doc = {
  openapi: string;
  servers: { url: string }[];
  paths: Record<string, Record<string, { operationId?: string }>>;
  components: { schemas: Record<string, unknown> };
};

describe('OpenAPI', () => {
  it('serves openapi.json listing /health and the Problem schema', async () => {
    const res = await request(app).get('/api/v1/openapi.json');

    expect(res.status).toBe(200);
    const doc = bodyOf<Doc>(res);
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.servers).toEqual([{ url: '/api/v1' }]);
    expect(doc.paths['/health']?.get?.operationId).toBe('getHealth');
    expect(Object.keys(doc.components.schemas)).toEqual(expect.arrayContaining(['Problem', 'Health']));
  });

  it('lists the A04 masters, settings and numbering endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string][] = [
      ['/masters/departments', 'get'],
      ['/masters/departments', 'post'],
      ['/masters/departments/options', 'get'],
      ['/masters/departments/{id}', 'patch'],
      ['/masters/departments/{id}/deactivate', 'post'],
      ['/masters/departments/{id}/activate', 'post'],
      ['/masters/doctors', 'get'],
      ['/masters/doctors/options', 'get'],
      ['/masters/services', 'post'],
      ['/masters/services/options', 'get'],
      ['/masters/service-categories', 'get'],
      ['/masters/payer-types/{id}', 'patch'],
      ['/hospital', 'get'],
      ['/hospital', 'put'],
      ['/hospital/public', 'get'],
      ['/settings', 'get'],
      ['/settings/{key}', 'put'],
      ['/numbering-formats', 'get'],
      ['/numbering-formats/{docType}', 'put'],
    ];
    const missing = expected.filter(([path, method]) => !doc.paths[path]?.[method]?.operationId);
    expect(missing).toEqual([]);
    // Plural operation names become hook names in hms-web (useListServiceCategories).
    expect(doc.paths['/masters/service-categories']?.get?.operationId).toBe('listServiceCategories');
    expect(doc.paths['/masters/departments']?.get?.operationId).toBe('listDepartments');
  });

  it('lists the A05 patient endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/patients/search', 'get', 'searchPatients'],
      ['/patients', 'post', 'createPatient'],
      ['/patients/duplicate-check', 'post', 'checkPatientDuplicates'],
      ['/patients/{id}', 'get', 'getPatient'],
      ['/patients/{id}', 'patch', 'updatePatient'],
      ['/patients/{id}/merge', 'post', 'mergePatients'],
      ['/patients/{id}/card', 'get', 'getPatientCard'],
      ['/patients/{id}/alerts', 'post', 'addPatientAlert'],
      ['/patients/{id}/alerts/{alertId}/deactivate', 'post', 'deactivatePatientAlert'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A06 OPD endpoints (+ three for W05), the display one with its own device token', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/opd/schedules', 'get', 'listOpdSchedules'],
      ['/opd/schedules', 'post', 'createOpdSchedule'],
      ['/opd/schedules/{id}', 'patch', 'updateOpdSchedule'],
      ['/opd/schedules/{id}/deactivate', 'post', 'deactivateOpdSchedule'],
      ['/opd/schedule-exceptions', 'get', 'listOpdScheduleExceptions'],
      ['/opd/schedule-exceptions', 'post', 'createOpdScheduleException'],
      ['/opd/schedule-exceptions/{id}/deactivate', 'post', 'deactivateOpdScheduleException'],
      ['/opd/doctors/{doctorId}/slots', 'get', 'getOpdSlots'],
      ['/opd/appointments', 'get', 'listOpdAppointments'],
      ['/opd/appointments', 'post', 'bookOpdAppointment'],
      ['/opd/appointments/{id}', 'get', 'getOpdAppointment'],
      ['/opd/appointments/{id}', 'patch', 'rescheduleOpdAppointment'],
      ['/opd/appointments/{id}/cancel', 'post', 'cancelOpdAppointment'],
      ['/opd/appointments/{id}/check-in', 'post', 'checkInOpdAppointment'],
      ['/opd/visits/walk-in', 'post', 'createOpdWalkIn'],
      ['/opd/visits/{id}', 'get', 'getOpdVisit'],
      ['/opd/queues/{doctorId}', 'get', 'getOpdQueue'],
      ['/opd/queues/{doctorId}/call-next', 'post', 'callNextOpdPatient'],
      ['/opd/visits/{id}/start', 'post', 'startOpdConsult'],
      ['/opd/visits/{id}/complete', 'post', 'completeOpdConsult'],
      ['/opd/visits/{id}/no-show', 'post', 'markOpdNoShow'],
      ['/opd/visits', 'get', 'listOpdVisits'],
      ['/opd/my-doctor', 'get', 'getMyOpdDoctor'],
      ['/opd/day-end', 'post', 'runOpdDayEnd'],
      ['/opd/display', 'get', 'getOpdDisplay'],
      ['/opd/display-devices', 'get', 'listOpdDisplayDevices'],
      ['/opd/display-devices', 'post', 'createOpdDisplayDevice'],
      ['/opd/display-devices/{id}/deactivate', 'post', 'deactivateOpdDisplayDevice'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
    const display = doc.paths['/opd/display']?.get as { security?: unknown } | undefined;
    expect(display?.security).toEqual([{ displayToken: [] }]);
  });

  it('lists the A07 billing endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/billing/charges', 'get', 'listBillingCharges'],
      ['/billing/invoices', 'post', 'createBillingInvoice'],
      ['/billing/invoices', 'get', 'listBillingInvoices'],
      ['/billing/invoices/{id}', 'get', 'getBillingInvoice'],
      ['/billing/invoices/{id}/lines', 'post', 'addBillingInvoiceLine'],
      ['/billing/invoices/{id}/lines/{lineId}', 'delete', 'removeBillingInvoiceLine'],
      ['/billing/invoices/{id}/discount', 'post', 'applyBillingDiscount'],
      ['/billing/invoices/{id}/finalize', 'post', 'finalizeBillingInvoice'],
      ['/billing/invoices/{id}/cancel', 'post', 'cancelBillingInvoice'],
      ['/billing/invoices/{id}/pdf', 'get', 'getBillingInvoicePdf'],
      ['/billing/discount-requests', 'get', 'listBillingDiscountRequests'],
      ['/billing/discount-requests/{id}/decide', 'post', 'decideBillingDiscount'],
      ['/billing/payments', 'post', 'collectBillingPayment'],
      ['/billing/payments/{id}/receipt', 'get', 'getBillingReceiptPdf'],
      ['/billing/refunds', 'post', 'requestBillingRefund'],
      ['/billing/refunds', 'get', 'listBillingRefunds'],
      ['/billing/refunds/{id}/decide', 'post', 'decideBillingRefund'],
      ['/billing/refunds/{id}/pay', 'post', 'payBillingRefund'],
      ['/billing/shifts', 'post', 'openBillingShift'],
      ['/billing/shifts', 'get', 'listBillingShifts'],
      ['/billing/shifts/current', 'get', 'getCurrentBillingShift'],
      ['/billing/shifts/current/close', 'post', 'closeBillingShift'],
      ['/billing/shifts/{id}/approve', 'post', 'approveBillingShift'],
      ['/billing/invoices/{id}/lines/{lineId}', 'patch', 'updateBillingInvoiceLine'],
      ['/billing/invoices/{id}/audit', 'get', 'getBillingInvoiceAudit'],
      ['/billing/cashiers', 'get', 'listBillingCashiers'],
      ['/users/names', 'get', 'getUserNames'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('serves Swagger UI at /api/v1/docs outside production', async () => {
    const res = await request(app).get('/api/v1/docs/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('swagger-ui');
  });

  it('lists the A08 stock and pharmacy endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/stock/items', 'get', 'listStockItems'],
      ['/stock/items', 'post', 'createStockItem'],
      ['/stock/items/lookup', 'get', 'lookupStockItem'],
      ['/stock/items/{id}', 'get', 'getStockItem'],
      ['/stock/items/{id}', 'patch', 'updateStockItem'],
      ['/stock/suppliers', 'get', 'listStockSuppliers'],
      ['/stock/suppliers', 'post', 'createStockSupplier'],
      ['/stock/suppliers/{id}', 'patch', 'updateStockSupplier'],
      ['/stock/grns', 'get', 'listStockGrns'],
      ['/stock/grns', 'post', 'createStockGrn'],
      ['/stock/grns/{id}', 'get', 'getStockGrn'],
      ['/stock/grns/{id}', 'put', 'updateStockGrn'],
      ['/stock/grns/{id}/finalize', 'post', 'finalizeStockGrn'],
      ['/stock/grns/{id}/cancel', 'post', 'cancelStockGrn'],
      ['/stock/purchase-returns', 'get', 'listStockPurchaseReturns'],
      ['/stock/purchase-returns', 'post', 'createStockPurchaseReturn'],
      ['/stock/adjustments', 'post', 'adjustStock'],
      ['/stock/write-offs', 'post', 'writeOffExpiredStock'],
      ['/stock/ledger', 'get', 'listStockLedger'],
      ['/stock/balances', 'get', 'listStockBalances'],
      ['/stock/near-expiry', 'get', 'listStockNearExpiry'],
      ['/stock/expired', 'get', 'listStockExpired'],
      ['/stock/reorder', 'get', 'listStockReorder'],
      ['/pharmacy/fefo', 'get', 'getPharmacyFefo'],
      ['/pharmacy/sales', 'post', 'createPharmacySale'],
      ['/pharmacy/sales/quote', 'post', 'quotePharmacySale'],
      ['/pharmacy/sales', 'get', 'listPharmacySales'],
      ['/pharmacy/sales/{id}', 'get', 'getPharmacySale'],
      ['/pharmacy/sales/{id}/cancel', 'post', 'cancelPharmacySale'],
      ['/pharmacy/sales/{id}/returns', 'post', 'returnPharmacySale'],
      ['/pharmacy/h1-register', 'get', 'listPharmacyH1Register'],
      ['/pharmacy/reports/daily-sales', 'get', 'getPharmacyDailySales'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A09 EMR endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/emr/visits/{visitId}/vitals', 'post', 'recordEmrVitals'],
      ['/emr/visits/{visitId}/summary', 'get', 'getEmrVisitSummary'],
      ['/emr/visits/{visitId}/note', 'put', 'saveEmrNote'],
      ['/emr/visits/{visitId}/note/sign', 'post', 'signEmrNote'],
      ['/emr/visits/{visitId}/note/addenda', 'post', 'addEmrNoteAddendum'],
      ['/emr/visits/{visitId}/prescription', 'put', 'saveEmrPrescription'],
      ['/emr/visits/{visitId}/prescription/sign', 'post', 'signEmrPrescription'],
      ['/emr/prescriptions/{id}/pdf', 'get', 'getEmrPrescriptionPdf'],
      ['/emr/patients/{patientId}/history', 'get', 'getEmrPatientHistory'],
      ['/emr/templates', 'get', 'listEmrTemplates'],
      ['/emr/templates', 'post', 'createEmrTemplate'],
      ['/emr/templates/{id}', 'patch', 'updateEmrTemplate'],
      ['/emr/drugs', 'get', 'searchEmrDrugs'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A11 IPD endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/ipd/wards', 'get', 'listIpdWards'],
      ['/ipd/wards', 'post', 'createIpdWard'],
      ['/ipd/wards/{id}', 'patch', 'updateIpdWard'],
      ['/ipd/rooms', 'get', 'listIpdRooms'],
      ['/ipd/rooms', 'post', 'createIpdRoom'],
      ['/ipd/rooms/{id}', 'patch', 'updateIpdRoom'],
      ['/ipd/beds', 'get', 'listIpdBeds'],
      ['/ipd/beds', 'post', 'createIpdBed'],
      ['/ipd/beds/{id}', 'patch', 'updateIpdBed'],
      ['/ipd/beds/{id}/status', 'patch', 'setIpdBedStatus'],
      ['/ipd/beds/board', 'get', 'getIpdBedBoard'],
      ['/ipd/admission-requests', 'post', 'createIpdAdmissionRequest'],
      ['/ipd/admission-requests', 'get', 'listIpdAdmissionRequests'],
      ['/ipd/admission-requests/{id}', 'get', 'getIpdAdmissionRequest'],
      ['/ipd/admission-requests/{id}/bed-suggestions', 'get', 'suggestIpdBeds'],
      ['/ipd/admission-requests/{id}/reserve', 'post', 'reserveIpdBed'],
      ['/ipd/admission-requests/{id}/cancel', 'post', 'cancelIpdAdmissionRequest'],
      ['/ipd/admissions', 'post', 'admitIpdPatient'],
      ['/ipd/admissions', 'get', 'listIpdAdmissions'],
      ['/ipd/admissions/{id}', 'get', 'getIpdAdmission'],
      ['/ipd/admissions/{id}', 'patch', 'updateIpdAdmission'],
      ['/ipd/admissions/{id}/cancel', 'post', 'cancelIpdAdmission'],
      ['/ipd/admissions/{id}/documents', 'post', 'uploadIpdDocument'],
      ['/ipd/admissions/{id}/transfers', 'post', 'requestIpdTransfer'],
      ['/ipd/transfers', 'get', 'listIpdTransfers'],
      ['/ipd/transfers/{id}/accept', 'post', 'acceptIpdTransfer'],
      ['/ipd/transfers/{id}/complete', 'post', 'completeIpdTransfer'],
      ['/ipd/transfers/{id}/cancel', 'post', 'cancelIpdTransfer'],
      ['/ipd/admissions/{id}/change-doctor', 'post', 'changeIpdDoctor'],
      ['/ipd/admissions/{id}/temporary-absence', 'post', 'startIpdTempAbsence'],
      ['/ipd/admissions/{id}/return', 'post', 'endIpdTempAbsence'],
      ['/ipd/admissions/{id}/passes', 'post', 'issueIpdPass'],
      ['/ipd/passes/{id}/revoke', 'post', 'revokeIpdPass'],
      ['/ipd/passes/scan', 'post', 'scanIpdPass'],
      ['/ipd/gate-log', 'get', 'listIpdGateLog'],
      ['/ipd/admissions/{id}/discharge-advice', 'post', 'adviseIpdDischarge'],
      ['/ipd/admissions/{id}/discharge-advice/cancel', 'post', 'cancelIpdDischargeAdvice'],
      ['/ipd/admissions/{id}/clearances/{item}', 'post', 'clearIpdDischargeItem'],
      ['/ipd/discharges', 'get', 'listIpdDischarges'],
      ['/ipd/admissions/{id}/discharge', 'post', 'dischargeIpdPatient'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A12 inpatient EMR and nursing endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const adm = '/emr/admissions/{admissionId}';
    const nur = '/nursing/admissions/{admissionId}';
    const expected: [string, string, string][] = [
      [`${adm}/orders`, 'post', 'createEmrOrder'],
      [`${adm}/orders`, 'get', 'listEmrOrders'],
      ['/emr/orders/{id}/stop', 'post', 'stopEmrOrder'],
      ['/emr/orders/{id}/complete', 'post', 'completeEmrOrder'],
      [`${adm}/notes`, 'post', 'createEmrIpNote'],
      [`${adm}/notes`, 'get', 'listEmrIpNotes'],
      ['/emr/ip-notes/{id}', 'patch', 'updateEmrIpNote'],
      ['/emr/ip-notes/{id}/sign', 'post', 'signEmrIpNote'],
      ['/emr/ip-notes/{id}/addenda', 'post', 'addEmrIpNoteAddendum'],
      [`${adm}/discharge-summary`, 'get', 'getEmrDischargeSummary'],
      [`${adm}/discharge-summary`, 'post', 'startEmrDischargeSummary'],
      [`${adm}/discharge-summary`, 'put', 'saveEmrDischargeSummary'],
      [`${adm}/discharge-summary/sign`, 'post', 'signEmrDischargeSummary'],
      [`${adm}/discharge-summary/addenda`, 'post', 'addEmrDischargeSummaryAddendum'],
      [`${adm}/discharge-summary/pdf`, 'get', 'emrDischargeSummaryPdf'],
      [`${adm}/death-record`, 'get', 'getEmrDeathRecord'],
      [`${adm}/death-record`, 'put', 'saveEmrDeathRecord'],
      [`${adm}/death-record/submit`, 'post', 'submitEmrDeathRecord'],
      [`${adm}/death-record/approve`, 'post', 'approveEmrDeathRecord'],
      [`${adm}/death-record/return`, 'post', 'returnEmrDeathRecord'],
      [`${adm}/death-record/pdf`, 'get', 'emrDeathRecordPdf'],
      ['/nursing/ward', 'get', 'nursingWardOverview'],
      [`${nur}/vitals`, 'post', 'recordNursingVitals'],
      [`${nur}/vitals`, 'get', 'nursingVitalsChart'],
      [`${nur}/assessment`, 'get', 'getNursingAssessment'],
      [`${nur}/assessment`, 'put', 'saveNursingAssessment'],
      [`${nur}/risk-scores`, 'post', 'recordNursingRiskScore'],
      [`${nur}/risk-scores`, 'get', 'listNursingRiskScores'],
      [`${nur}/io`, 'post', 'recordNursingIo'],
      [`${nur}/io`, 'get', 'nursingIoChart'],
      [`${nur}/notes`, 'post', 'createNursingNote'],
      [`${nur}/notes`, 'get', 'listNursingNotes'],
      [`${nur}/handovers`, 'post', 'createNursingHandover'],
      [`${nur}/handovers`, 'get', 'listNursingHandovers'],
      [`${nur}/tasks`, 'post', 'createNursingTask'],
      [`${nur}/tasks`, 'get', 'listNursingTasks'],
      ['/nursing/tasks/{id}/done', 'post', 'completeNursingTask'],
      ['/nursing/tasks/{id}/cancel', 'post', 'cancelNursingTask'],
      [`${nur}/mar`, 'get', 'nursingMar'],
      ['/nursing/mar/{id}/administer', 'post', 'administerNursingDose'],
      ['/nursing/mar/{id}/not-given', 'post', 'notGivenNursingDose'],
      [`${nur}/mar/prn`, 'post', 'giveNursingPrnDose'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A13 inpatient pharmacy endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/pharmacy/stores', 'get', 'listPharmacyStores'],
      ['/pharmacy/stores', 'post', 'createPharmacyStore'],
      ['/pharmacy/stores/{id}', 'patch', 'updatePharmacyStore'],
      ['/pharmacy/stores/{id}/par-levels', 'get', 'pharmacyParLevels'],
      ['/pharmacy/stores/{id}/par-levels', 'put', 'setPharmacyParLevels'],
      ['/pharmacy/ip/worklist', 'get', 'pharmacyIpWorklist'],
      ['/pharmacy/ip/admissions/{admissionId}/orders', 'get', 'pharmacyAdmissionOrders'],
      ['/pharmacy/ip/orders/{orderId}/verify', 'post', 'verifyPharmacyOrder'],
      ['/pharmacy/ip/orders/{orderId}/query', 'post', 'queryPharmacyOrder'],
      ['/pharmacy/ip/orders/{orderId}/answer', 'post', 'answerPharmacyOrderQuery'],
      ['/pharmacy/indents', 'get', 'listPharmacyIndents'],
      ['/pharmacy/indents', 'post', 'createPharmacyIndent'],
      ['/pharmacy/indents/{id}', 'get', 'getPharmacyIndent'],
      ['/pharmacy/ip/issues', 'post', 'createPharmacyIssue'],
      ['/pharmacy/indents/from-par', 'post', 'createPharmacyIndentFromPar'],
      ['/pharmacy/transfers', 'post', 'createPharmacyTransfer'],
      ['/pharmacy/indents/{id}/pick', 'post', 'pickPharmacyIndent'],
      ['/pharmacy/indents/{id}/check', 'post', 'checkPharmacyIndent'],
      ['/pharmacy/indents/{id}/dispatch', 'post', 'dispatchPharmacyIndent'],
      ['/pharmacy/indents/{id}/receive', 'post', 'receivePharmacyIndent'],
      ['/pharmacy/indents/{id}/resolve', 'post', 'resolvePharmacyIndentPick'],
      ['/pharmacy/indents/{id}/cancel', 'post', 'cancelPharmacyIndent'],
      ['/pharmacy/cart-fill/run', 'post', 'runPharmacyCartFill'],
      ['/pharmacy/ward-stock/use', 'post', 'recordPharmacyWardUse'],
      ['/pharmacy/ip/admissions/{admissionId}/issued', 'get', 'pharmacyIssuedForAdmission'],
      ['/pharmacy/ip/returns', 'get', 'listPharmacyIpReturns'],
      ['/pharmacy/ip/returns', 'post', 'createPharmacyIpReturn'],
      ['/pharmacy/ip/returns/{id}/accept', 'post', 'acceptPharmacyIpReturn'],
      ['/pharmacy/ip/returns/{id}/reject', 'post', 'rejectPharmacyIpReturn'],
      ['/pharmacy/ip/admissions/{admissionId}/clear', 'post', 'pharmacyDischargeClear'],
      ['/pharmacy/registers/{type}', 'get', 'pharmacyControlledRegister'],
      ['/pharmacy/controlled/wastage', 'post', 'recordPharmacyWastage'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A16 lab endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/lab/tests', 'post', 'createLabTest'],
      ['/lab/tests/{id}/ranges', 'post', 'addLabRange'],
      ['/lab/panels', 'post', 'createLabPanel'],
      ['/lab/analyzers', 'get', 'listLabAnalyzers'],
      ['/lab/catalog', 'get', 'labCatalog'],
      ['/lab/orders', 'post', 'createLabOrder'],
      ['/lab/orders/{id}', 'get', 'getLabOrder'],
      ['/lab/orders/{id}/lines/{lineId}/cancel', 'post', 'cancelLabOrderLine'],
      ['/lab/orders/{id}/labels', 'post', 'makeLabLabels'],
      ['/lab/samples/{id}/collect', 'post', 'collectLabSample'],
      ['/lab/samples/receive', 'post', 'receiveLabSamples'],
      ['/lab/samples/{id}/reject', 'post', 'rejectLabSample'],
      ['/lab/samples/{id}/aliquots', 'post', 'aliquotLabSample'],
      ['/lab/worklist', 'get', 'labWorklist'],
      ['/lab/results', 'post', 'enterLabResults'],
      ['/lab/results/verify', 'post', 'verifyLabResults'],
      ['/lab/results/authorise', 'post', 'authoriseLabResults'],
      ['/lab/results/{id}/amend', 'post', 'amendLabResult'],
      ['/lab/critical-calls', 'post', 'logLabCriticalCall'],
      ['/lab/critical', 'get', 'labCriticalPending'],
      ['/lab/reports/{id}/pdf', 'get', 'labReportPdf'],
      ['/lab/patients/{id}/cumulative', 'get', 'labCumulative'],
      ['/lab/qc/runs', 'post', 'recordLabQcRun'],
      ['/lab/qc/locks/{id}/action', 'post', 'labQcCorrectiveAction'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A19 ER endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/er/bays', 'get', 'listErBays'],
      ['/er/bays', 'post', 'createErBay'],
      ['/er/bays/{id}', 'patch', 'updateErBay'],
      ['/er/visits', 'post', 'createErVisit'],
      ['/er/visits', 'get', 'listErVisits'],
      ['/er/visits/{id}', 'get', 'getErVisit'],
      ['/er/visits/{id}', 'patch', 'updateErVisit'],
      ['/er/triage/preview', 'post', 'previewErEsi'],
      ['/er/visits/{id}/triage', 'post', 'triageErVisit'],
      ['/er/visits/{id}/take', 'post', 'takeErVisit'],
      ['/er/visits/{id}/treatments', 'post', 'addErTreatment'],
      ['/er/visits/{id}/notes', 'post', 'addErNote'],
      ['/er/visits/{id}/disposition', 'post', 'disposeErVisit'],
      ['/er/board', 'get', 'erBoard'],
      ['/er/pre-alerts', 'get', 'listErPreAlerts'],
      ['/er/pre-alerts', 'post', 'createErPreAlert'],
      ['/er/pre-alerts/{id}/cancel', 'post', 'cancelErPreAlert'],
      ['/er/visits/{id}/mlc', 'post', 'createErMlc'],
      ['/er/mlc', 'get', 'listErMlc'],
      ['/er/mlc/{id}', 'get', 'getErMlc'],
      ['/er/mlc/{id}', 'patch', 'updateErMlc'],
      ['/er/mlc/{id}/sign', 'post', 'signErMlc'],
      ['/er/mlc/{id}/addenda', 'post', 'addErMlcAddendum'],
      ['/er/mlc/{id}/evidence', 'post', 'addErMlcEvidence'],
      ['/codes', 'post', 'activateCode'],
      ['/codes', 'get', 'listCodes'],
      ['/codes/{id}', 'get', 'getCode'],
      ['/codes/{id}/events', 'post', 'addCodeEvent'],
      ['/codes/{id}/close', 'post', 'closeCode'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('lists the A20 OT endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/ot/theatres', 'get', 'listOtTheatres'],
      ['/ot/theatres', 'post', 'createOtTheatre'],
      ['/ot/theatres/{id}', 'patch', 'updateOtTheatre'],
      ['/ot/procedures', 'get', 'listOtProcedures'],
      ['/ot/procedures', 'post', 'createOtProcedure'],
      ['/ot/procedures/{id}', 'patch', 'updateOtProcedure'],
      ['/ot/privileges', 'get', 'listOtPrivileges'],
      ['/ot/privileges', 'post', 'grantOtPrivilege'],
      ['/ot/privileges/{id}', 'patch', 'updateOtPrivilege'],
      ['/ot/cases', 'post', 'createOtCase'],
      ['/ot/cases', 'get', 'listOtCases'],
      ['/ot/board', 'get', 'getOtBoard'],
      ['/ot/cases/{id}', 'get', 'getOtCase'],
      ['/ot/cases/{id}/schedule', 'patch', 'scheduleOtCase'],
      ['/ot/cases/{id}/postpone', 'post', 'postponeOtCase'],
      ['/ot/cases/{id}/cancel', 'post', 'cancelOtCase'],
      ['/ot/cases/{id}/pac', 'post', 'recordOtPac'],
      ['/ot/cases/{id}/preop', 'post', 'saveOtPreop'],
      ['/ot/cases/{id}/checklist/{stage}', 'post', 'completeOtChecklist'],
      ['/ot/cases/{id}/checklist/{stage}/addenda', 'post', 'addOtChecklistAddendum'],
      ['/ot/cases/{id}/times', 'post', 'recordOtTime'],
      ['/ot/cases/{id}/anaesthesia', 'post', 'addOtAnaesthesiaEntries'],
      ['/ot/cases/{id}/anaesthesia/sign', 'post', 'signOtAnaesthesia'],
      ['/ot/cases/{id}/anaesthesia/addenda', 'post', 'addOtAnaesthesiaAddendum'],
      ['/ot/cases/{id}/counts', 'put', 'saveOtCounts'],
      ['/ot/cases/{id}/specimens', 'post', 'addOtSpecimen'],
      ['/ot/cases/{id}/notes', 'post', 'addOtNote'],
      ['/ot/cases/{id}/implants', 'post', 'addOtImplant'],
      ['/ot/cases/{id}/implants/{implantId}/sticker', 'post', 'uploadOtImplantSticker'],
      ['/ot/cases/{id}/consumption', 'post', 'addOtConsumption'],
      ['/ot/cases/{id}/pacu', 'post', 'addOtPacuEntry'],
      ['/ot/cases/{id}/pacu/discharge', 'post', 'dischargeOtPacu'],
    ];
    const wrong = expected.filter(([path, method, id]) => doc.paths[path]?.[method]?.operationId !== id);
    expect(wrong).toEqual([]);
  });

  it('declares the Idempotency-Key header on the OT implant and consumption routes', async () => {
    const res = await request(app).get('/api/v1/openapi.json');
    const paths = bodyOf<{
      paths: Record<
        string,
        Record<string, { parameters?: { in: string; name: string; required?: boolean }[] }>
      >;
    }>(res).paths;
    for (const p of ['/ot/cases/{id}/implants', '/ot/cases/{id}/consumption']) {
      const header = paths[p]?.post?.parameters?.find(
        (x) => x.in === 'header' && x.name === 'Idempotency-Key',
      );
      expect(header?.required).toBe(true);
    }
  });

  it('lists the A23 HR core endpoints', async () => {
    const doc = bodyOf<Doc>(await request(app).get('/api/v1/openapi.json'));
    const expected: [string, string, string][] = [
      ['/hr/employees', 'get', 'listHrEmployees'],
      ['/hr/employees', 'post', 'createHrEmployee'],
      ['/hr/employees/{id}', 'get', 'getHrEmployee'],
      ['/hr/employees/{id}', 'patch', 'updateHrEmployee'],
      ['/hr/employees/{id}/onboarding/{key}', 'post', 'setHrOnboardingItem'],
      ['/hr/employees/{id}/join', 'post', 'joinHrEmployee'],
      ['/hr/employees/{id}/events', 'post', 'addHrEmployeeEvent'],
      ['/hr/employees/{id}/suspend', 'post', 'suspendHrEmployee'],
      ['/hr/employees/{id}/reinstate', 'post', 'reinstateHrEmployee'],
      ['/hr/employees/{id}/credentials', 'post', 'addHrCredential'],
      ['/hr/credentials/{id}/verify', 'post', 'verifyHrCredential'],
      ['/hr/credentials/{id}/revoke', 'post', 'revokeHrCredential'],
      ['/hr/credentials/expiring', 'get', 'listHrExpiringCredentials'],
      ['/hr/employees/{id}/privileges', 'post', 'requestHrPrivilege'],
      ['/hr/privileges', 'get', 'listHrPrivileges'],
      ['/hr/privileges/check', 'get', 'checkHrPrivilege'],
      ['/hr/privileges/{id}/decide', 'post', 'decideHrPrivilege'],
      ['/hr/privileges/{id}/suspend', 'post', 'suspendHrPrivilege'],
      ['/hr/privileges/{id}/reinstate', 'post', 'reinstateHrPrivilege'],
      ['/hr/privileges/{id}/revoke', 'post', 'revokeHrPrivilege'],
      ['/hr/shifts', 'get', 'listHrShifts'],
      ['/hr/shifts', 'post', 'createHrShift'],
      ['/hr/shifts/{id}', 'patch', 'updateHrShift'],
      ['/hr/roster/requirements', 'get', 'getHrRosterRequirements'],
      ['/hr/roster/requirements', 'put', 'setHrRosterRequirements'],
      ['/hr/roster', 'get', 'getHrRoster'],
      ['/hr/roster', 'put', 'saveHrRoster'],
      ['/hr/roster/publish', 'post', 'publishHrRoster'],
      ['/hr/roster/swaps', 'get', 'listHrSwaps'],
      ['/hr/roster/swaps', 'post', 'requestHrSwap'],
      ['/hr/roster/swaps/{id}/decide', 'post', 'decideHrSwap'],
      ['/hr/attendance/punches', 'post', 'addHrPunches'],
      ['/hr/attendance', 'get', 'getHrAttendance'],
      ['/hr/employees/{id}/regularisations', 'post', 'addHrRegularisation'],
      ['/hr/regularisations', 'get', 'listHrRegularisations'],
      ['/hr/regularisations/{id}/decide', 'post', 'decideHrRegularisation'],
      ['/hr/leave-types', 'get', 'listHrLeaveTypes'],
      ['/hr/leave-types', 'post', 'createHrLeaveType'],
      ['/hr/leave-types/{id}', 'patch', 'updateHrLeaveType'],
      ['/hr/employees/{id}/leave-balances', 'get', 'getHrLeaveBalances'],
      ['/hr/employees/{id}/leave-adjustments', 'post', 'adjustHrLeave'],
      ['/hr/leave/carry-forward', 'post', 'carryForwardHrLeave'],
      ['/hr/employees/{id}/leave', 'post', 'applyHrLeaveFor'],
      ['/hr/leave', 'get', 'listHrLeave'],
      ['/hr/leave/{id}/decide', 'post', 'decideHrLeave'],
      ['/hr/leave/{id}/cancel', 'post', 'cancelHrLeave'],
      ['/hr/employees/{id}/exit', 'post', 'startHrExit'],
      ['/hr/exits', 'get', 'listHrExits'],
      ['/hr/exits/{id}/clearance/{key}', 'post', 'clearHrExitItem'],
      ['/hr/exits/{id}/complete', 'post', 'completeHrExit'],
      ['/hr/exits/{id}/withdraw', 'post', 'withdrawHrExit'],
      ['/hr/me', 'get', 'getHrMe'],
      ['/hr/me/attendance', 'get', 'getHrMyAttendance'],
      ['/hr/me/leave', 'post', 'applyHrLeave'],
      ['/hr/me/regularisations', 'post', 'requestHrRegularisation'],
      ['/hr/jobs/daily', 'post', 'runHrDaily'],
      ['/hr/employees/{id}/documents', 'post', 'uploadHrDocument'],
      ['/hr/credentials/{id}/file', 'post', 'uploadHrCredentialFile'],
      ['/hr/attendance/import', 'post', 'importHrPunches'],
    ];
    for (const [path, method, operationId] of expected) {
      expect(doc.paths[path]?.[method]?.operationId, `${method} ${path}`).toBe(operationId);
    }
  });
});
