// Demo masters for a 100-bed general hospital in Bihar: realistic enough to try every screen.
// Rates are in RUPEES here (the seed converts to paise). Names and registration numbers are made up.
// GST: healthcare services are exempt (0); only a few non-clinical extras carry 18 %. TO CONFIRM with the client's CA.

export const HOSPITAL = {
  name: 'Sunrise Multispeciality Hospital (demo)',
  address: 'Bailey Road, Patna, Bihar 800014',
  phone: '0612-2500000',
  email: 'info@sunrise-demo.example',
  registrationNo: 'BR/CEA/2026/0001',
};

export const PAYER_TYPES = [
  ['CASH', 'Cash / self-pay'],
  ['CORPORATE', 'Corporate (company pays)'],
] as const;

type DeptType = 'CLINICAL' | 'SERVICE' | 'ADMIN';
export const DEPARTMENTS: [code: string, name: string, type: DeptType][] = [
  ['GEN-MED', 'General Medicine', 'CLINICAL'],
  ['GEN-SURG', 'General Surgery', 'CLINICAL'],
  ['ORTHO', 'Orthopaedics', 'CLINICAL'],
  ['OBG', 'Obstetrics & Gynaecology', 'CLINICAL'],
  ['PAED', 'Paediatrics', 'CLINICAL'],
  ['CARDIO', 'Cardiology', 'CLINICAL'],
  ['ENT', 'ENT', 'CLINICAL'],
  ['OPHTH', 'Ophthalmology', 'CLINICAL'],
  ['DERM', 'Dermatology', 'CLINICAL'],
  ['DENTAL', 'Dental', 'CLINICAL'],
  ['PATH', 'Pathology Laboratory', 'SERVICE'],
  ['RADIO', 'Radiology & Imaging', 'SERVICE'],
];

// code, name, qualification, department, consultation ₹, follow-up ₹, follow-up days
export const DOCTORS: [string, string, string, string, number, number, number][] = [
  ['DR-001', 'Dr. Rajesh Kumar Sinha', 'MBBS, MD (Medicine)', 'GEN-MED', 500, 300, 7],
  ['DR-002', 'Dr. Anita Verma', 'MBBS, MD (Medicine)', 'GEN-MED', 400, 200, 7],
  ['DR-003', 'Dr. Mohammad Arif', 'MBBS, DNB (Medicine)', 'GEN-MED', 400, 200, 10],
  ['DR-004', 'Dr. Sanjay Prasad', 'MBBS, MS (Surgery)', 'GEN-SURG', 600, 300, 7],
  ['DR-005', 'Dr. Kavita Singh', 'MBBS, MS (Surgery)', 'GEN-SURG', 500, 300, 7],
  ['DR-006', 'Dr. Amit Ranjan', 'MBBS, MS (Ortho)', 'ORTHO', 700, 400, 10],
  ['DR-007', 'Dr. Neha Jha', 'MBBS, D.Ortho', 'ORTHO', 500, 300, 10],
  ['DR-008', 'Dr. Sunita Mishra', 'MBBS, MS (OBG)', 'OBG', 600, 300, 15],
  ['DR-009', 'Dr. Priya Kumari', 'MBBS, DGO', 'OBG', 500, 300, 15],
  ['DR-010', 'Dr. Vikash Choudhary', 'MBBS, MD (Paediatrics)', 'PAED', 500, 250, 7],
  ['DR-011', 'Dr. Ritu Raj', 'MBBS, DCH', 'PAED', 400, 200, 7],
  ['DR-012', 'Dr. Alok Kumar Thakur', 'MBBS, MD, DM (Cardiology)', 'CARDIO', 1000, 500, 15],
  ['DR-013', 'Dr. Shweta Pandey', 'MBBS, MD (Medicine), DNB (Cardiology)', 'CARDIO', 900, 500, 15],
  ['DR-014', 'Dr. Manoj Kumar', 'MBBS, MS (ENT)', 'ENT', 500, 300, 7],
  ['DR-015', 'Dr. Farah Naaz', 'MBBS, MS (Ophthalmology)', 'OPHTH', 500, 300, 10],
  ['DR-016', 'Dr. Deepak Yadav', 'MBBS, DO', 'OPHTH', 400, 200, 10],
  ['DR-017', 'Dr. Pooja Agarwal', 'MBBS, MD (Dermatology)', 'DERM', 600, 300, 15],
  ['DR-018', 'Dr. Rakesh Gupta', 'BDS, MDS', 'DENTAL', 300, 150, 7],
  ['DR-019', 'Dr. Smita Sahu', 'MBBS, MD (Pathology)', 'PATH', 500, 300, 7],
  ['DR-020', 'Dr. Arun Kumar Das', 'MBBS, MD (Radiodiagnosis)', 'RADIO', 500, 300, 7],
];

export const SERVICE_CATEGORIES = [
  ['REG', 'Registration & consultation'],
  ['PROC', 'Procedures'],
  ['NURS', 'Nursing & injections'],
  ['LAB', 'Laboratory tests'],
  ['RAD', 'Radiology & imaging'],
  ['CARD-DX', 'Cardiac tests'],
  ['ROOM', 'Room & bed charges'],
  ['OT', 'Operation theatre'],
  ['DENT', 'Dental procedures'],
  ['PHYSIO', 'Physiotherapy'],
  ['AMB', 'Ambulance'],
  ['MISC', 'Miscellaneous'],
] as const;

// code, name, category, department | null, rate ₹, GST %
type Row = [string, string, string, string | null, number, number?];
const lab = (code: string, name: string, rate: number): Row => [`LAB-${code}`, name, 'LAB', 'PATH', rate];
const rad = (code: string, name: string, rate: number): Row => [`RAD-${code}`, name, 'RAD', 'RADIO', rate];

export const SERVICES: Row[] = [
  ['REG-NEW', 'New patient registration', 'REG', null, 100],
  ['REG-RENEW', 'Registration renewal (yearly)', 'REG', null, 50],
  ['CONS-EMERG', 'Emergency consultation', 'REG', 'GEN-MED', 800],
  ['CONS-VISIT', 'Doctor visit (IPD, per visit)', 'REG', null, 500],
  ['CONS-CROSS', 'Cross consultation (IPD)', 'REG', null, 700],
  ['CONS-NIGHT', 'Night consultation surcharge', 'REG', null, 300],
  ['CONS-TELE', 'Teleconsultation', 'REG', null, 300],

  ['PROC-DRESS-S', 'Dressing (small)', 'PROC', 'GEN-SURG', 150],
  ['PROC-DRESS-L', 'Dressing (large)', 'PROC', 'GEN-SURG', 350],
  ['PROC-SUTURE', 'Suturing (up to 5 stitches)', 'PROC', 'GEN-SURG', 500],
  ['PROC-SUT-REM', 'Suture removal', 'PROC', 'GEN-SURG', 200],
  ['PROC-ID', 'Incision and drainage', 'PROC', 'GEN-SURG', 1200],
  ['PROC-POP-S', 'Plaster of Paris (short)', 'PROC', 'ORTHO', 800],
  ['PROC-POP-L', 'Plaster of Paris (long)', 'PROC', 'ORTHO', 1500],
  ['PROC-SLAB', 'Slab application', 'PROC', 'ORTHO', 600],
  ['PROC-JOINT-INJ', 'Intra-articular injection', 'PROC', 'ORTHO', 1000],
  ['PROC-CATH', 'Urinary catheterisation', 'PROC', null, 400],
  ['PROC-RT', 'Ryles tube insertion', 'PROC', null, 400],
  ['PROC-NEB', 'Nebulisation', 'PROC', null, 150],
  ['PROC-EAR-WAX', 'Ear wax removal', 'PROC', 'ENT', 300],
  ['PROC-FB-REM', 'Foreign body removal (ENT)', 'PROC', 'ENT', 800],
  ['PROC-EYE-WASH', 'Eye wash / irrigation', 'PROC', 'OPHTH', 200],
  ['PROC-REFRACT', 'Refraction test', 'PROC', 'OPHTH', 200],
  ['PROC-TONO', 'Tonometry', 'PROC', 'OPHTH', 250],
  ['PROC-PAP', 'PAP smear collection', 'PROC', 'OBG', 400],
  ['PROC-CAUTERY', 'Skin cautery (per lesion)', 'PROC', 'DERM', 600],

  ['NURS-INJ-IM', 'Injection charges (IM)', 'NURS', null, 50],
  ['NURS-INJ-IV', 'Injection charges (IV)', 'NURS', null, 80],
  ['NURS-IV-SET', 'IV cannulation', 'NURS', null, 200],
  ['NURS-DRIP', 'IV drip administration (per bottle)', 'NURS', null, 150],
  ['NURS-BT', 'Blood transfusion charges', 'NURS', null, 800],
  ['NURS-O2-HR', 'Oxygen (per hour)', 'NURS', null, 100],
  ['NURS-MONITOR', 'Cardiac monitor (per day)', 'NURS', null, 800],
  ['NURS-DAY', 'Nursing charges (per day)', 'NURS', null, 500],

  lab('CBC', 'Complete blood count (CBC)', 300),
  lab('HB', 'Haemoglobin', 100),
  lab('ESR', 'ESR', 100),
  lab('BG', 'Blood group & Rh', 100),
  lab('BT-CT', 'Bleeding time / clotting time', 150),
  lab('PT-INR', 'Prothrombin time (PT/INR)', 400),
  lab('FBS', 'Blood sugar (fasting)', 80),
  lab('PPBS', 'Blood sugar (post prandial)', 80),
  lab('RBS', 'Blood sugar (random)', 80),
  lab('HBA1C', 'HbA1c', 500),
  lab('LFT', 'Liver function test (LFT)', 600),
  lab('KFT', 'Kidney function test (KFT)', 600),
  lab('LIPID', 'Lipid profile', 600),
  lab('TFT', 'Thyroid profile (T3, T4, TSH)', 600),
  lab('TSH', 'TSH', 300),
  lab('ELECT', 'Serum electrolytes (Na, K, Cl)', 450),
  lab('UREA', 'Blood urea', 150),
  lab('CREAT', 'Serum creatinine', 150),
  lab('URIC', 'Uric acid', 200),
  lab('CALC', 'Serum calcium', 250),
  lab('BILI', 'Serum bilirubin', 200),
  lab('CRP', 'C-reactive protein (CRP)', 450),
  lab('RA', 'RA factor', 400),
  lab('ASO', 'ASO titre', 400),
  lab('WIDAL', 'Widal test', 200),
  lab('MP', 'Malaria parasite (smear)', 150),
  lab('MP-RDT', 'Malaria rapid test', 300),
  lab('DENGUE', 'Dengue NS1 / IgM / IgG', 900),
  lab('TYPHI', 'Typhidot', 600),
  lab('HIV', 'HIV I & II', 400),
  lab('HBSAG', 'HBsAg', 300),
  lab('HCV', 'Anti HCV', 500),
  lab('VDRL', 'VDRL', 150),
  lab('URINE-RE', 'Urine routine & microscopy', 150),
  lab('URINE-CS', 'Urine culture & sensitivity', 700),
  lab('BLOOD-CS', 'Blood culture & sensitivity', 900),
  lab('STOOL-RE', 'Stool routine', 150),
  lab('UPT', 'Urine pregnancy test', 150),
  lab('VITD', 'Vitamin D (25-OH)', 1200),
  lab('VITB12', 'Vitamin B12', 900),
  lab('IRON', 'Iron studies', 900),
  lab('PSA', 'PSA (total)', 700),
  lab('TROP-I', 'Troponin I', 1000),
  lab('DDIMER', 'D-dimer', 1200),
  lab('ABG', 'Arterial blood gas (ABG)', 1000),
  lab('FNAC', 'FNAC', 1200),
  lab('BIOPSY-S', 'Histopathology (small specimen)', 1500),

  rad('XR-CHEST', 'X-ray chest PA', 350),
  rad('XR-ABD', 'X-ray abdomen (erect)', 400),
  rad('XR-KUB', 'X-ray KUB', 400),
  rad('XR-SPINE-C', 'X-ray cervical spine AP/Lat', 600),
  rad('XR-SPINE-L', 'X-ray lumbar spine AP/Lat', 600),
  rad('XR-KNEE', 'X-ray knee AP/Lat', 500),
  rad('XR-HAND', 'X-ray hand / wrist', 400),
  rad('XR-PNS', 'X-ray PNS', 400),
  rad('USG-ABD', 'USG whole abdomen', 1000),
  rad('USG-PELVIS', 'USG pelvis', 800),
  rad('USG-OBS', 'USG obstetric', 1000),
  rad('USG-KUB', 'USG KUB', 800),
  rad('USG-TVS', 'USG transvaginal', 1200),
  rad('USG-NECK', 'USG neck / thyroid', 1000),
  rad('USG-SCROT', 'USG scrotum', 1000),
  rad('USG-DOP-LL', 'Colour Doppler (one limb)', 2500),
  rad('CT-HEAD', 'CT head (plain)', 2500),
  rad('CT-HEAD-C', 'CT head (contrast)', 3500),
  rad('CT-CHEST', 'CT chest (HRCT)', 4000),
  rad('CT-ABD', 'CT abdomen (contrast)', 6000),
  rad('CT-KUB', 'CT KUB (plain)', 4000),
  rad('MRI-BRAIN', 'MRI brain', 6500),
  rad('MRI-LS', 'MRI lumbar spine', 6500),
  rad('MRI-KNEE', 'MRI knee', 6500),

  ['CARD-ECG', 'ECG (12 lead)', 'CARD-DX', 'CARDIO', 250],
  ['CARD-ECHO', '2D echocardiography', 'CARD-DX', 'CARDIO', 2000],
  ['CARD-TMT', 'Treadmill test (TMT)', 'CARD-DX', 'CARDIO', 2000],
  ['CARD-HOLTER', 'Holter monitoring (24 h)', 'CARD-DX', 'CARDIO', 3000],
  ['CARD-ABPM', 'Ambulatory BP monitoring', 'CARD-DX', 'CARDIO', 2000],

  ['ROOM-GEN', 'General ward bed (per day)', 'ROOM', null, 1000],
  ['ROOM-SEMI', 'Semi-private room (per day)', 'ROOM', null, 2000],
  ['ROOM-PVT', 'Private room (per day)', 'ROOM', null, 3500],
  ['ROOM-DLX', 'Deluxe room (per day)', 'ROOM', null, 5000],
  ['ROOM-ICU', 'ICU bed (per day)', 'ROOM', null, 6000],
  ['ROOM-NICU', 'NICU bed (per day)', 'ROOM', 'PAED', 5000],
  ['ROOM-HDU', 'HDU bed (per day)', 'ROOM', null, 4000],
  ['ROOM-DAYCARE', 'Day care bed (up to 8 h)', 'ROOM', null, 800],
  ['ROOM-LABOUR', 'Labour room charges', 'ROOM', 'OBG', 3000],

  ['OT-MINOR', 'Minor OT charges', 'OT', 'GEN-SURG', 3000],
  ['OT-MAJOR', 'Major OT charges', 'OT', 'GEN-SURG', 10000],
  ['OT-LSCS', 'LSCS package OT charges', 'OT', 'OBG', 12000],
  ['OT-NVD', 'Normal delivery charges', 'OT', 'OBG', 8000],
  ['OT-ANAES-GA', 'Anaesthesia charges (general)', 'OT', null, 5000],
  ['OT-ANAES-SA', 'Anaesthesia charges (spinal)', 'OT', null, 3500],
  ['OT-ASSIST', 'Assistant surgeon charges', 'OT', null, 3000],
  ['OT-RECOVERY', 'Recovery room (per hour)', 'OT', null, 500],

  ['DENT-SCALING', 'Scaling and polishing', 'DENT', 'DENTAL', 800],
  ['DENT-EXTRACT', 'Tooth extraction (simple)', 'DENT', 'DENTAL', 500],
  ['DENT-EXT-SURG', 'Surgical extraction', 'DENT', 'DENTAL', 2000],
  ['DENT-FILL', 'Filling (composite)', 'DENT', 'DENTAL', 1000],
  ['DENT-RCT', 'Root canal treatment (per tooth)', 'DENT', 'DENTAL', 3500],
  ['DENT-CROWN', 'Crown (metal ceramic)', 'DENT', 'DENTAL', 5000],
  ['DENT-OPG', 'OPG X-ray', 'DENT', 'DENTAL', 400],

  ['PHYSIO-SESSION', 'Physiotherapy session', 'PHYSIO', 'ORTHO', 300],
  ['PHYSIO-IFT', 'IFT therapy', 'PHYSIO', 'ORTHO', 250],
  ['PHYSIO-TRACTION', 'Traction', 'PHYSIO', 'ORTHO', 250],
  ['PHYSIO-ULTRA', 'Ultrasound therapy', 'PHYSIO', 'ORTHO', 250],

  ['AMB-CITY', 'Ambulance (within city)', 'AMB', null, 800],
  ['AMB-KM', 'Ambulance (per km outside city)', 'AMB', null, 25],
  ['AMB-ALS', 'ALS ambulance (within city)', 'AMB', null, 2500],

  ['MISC-MED-CERT', 'Medical certificate', 'MISC', null, 200],
  ['MISC-FIT-CERT', 'Fitness certificate', 'MISC', null, 300],
  ['MISC-DUP-REPORT', 'Duplicate report / bill copy', 'MISC', null, 50],
  ['MISC-MLC', 'MLC documentation charges', 'MISC', null, 500],
  ['MISC-ATTENDANT', 'Attendant pass (extra)', 'MISC', null, 50],
  ['MISC-TV', 'Television in room (per day)', 'MISC', null, 200, 18],
  ['MISC-AC-EXTRA', 'Extra bed for attendant (per day)', 'MISC', null, 300, 18],
  ['MISC-COSMETIC-PEEL', 'Chemical peel (cosmetic)', 'MISC', 'DERM', 2500, 18],
  ['MISC-HAIR-PRP', 'PRP for hair (cosmetic)', 'MISC', 'DERM', 4000, 18],
];

// ---- laboratory (A16): a starter catalog for the DEV branch -------------------------------------------------------
// DEMO VALUES ONLY: common published adult intervals, for trying the screens. Not clinical advice: the hospital's
// Lab Director replaces every interval, critical limit and measuring range before go-live.
type LabRange = {
  sex?: 'M' | 'F' | 'ANY';
  ageFromDays?: number;
  ageToDays?: number;
  low?: number;
  high?: number;
  criticalLow?: number;
  criticalHigh?: number;
  text?: string;
};
export type LabTestRow = {
  code: string;
  name: string;
  department: 'BIOCHEM' | 'HAEM' | 'COAG' | 'IMMUNO' | 'CLIN_PATH';
  sampleType: 'WHOLE_BLOOD' | 'SERUM' | 'PLASMA' | 'URINE';
  container: 'EDTA' | 'SST' | 'CITRATE' | 'FLUORIDE' | 'URINE_CUP';
  unit?: string;
  decimals?: number;
  resultType?: 'NUMERIC' | 'TEXT' | 'OPTION' | 'FORMULA';
  options?: string[];
  formula?: string;
  amr?: [number, number];
  method?: string;
  service?: string;
  ranges: LabRange[];
};
const ADULT = 18 * 365;
export const LAB_TESTS: LabTestRow[] = [
  {
    code: 'HB',
    name: 'Haemoglobin',
    department: 'HAEM',
    sampleType: 'WHOLE_BLOOD',
    container: 'EDTA',
    unit: 'g/dL',
    method: 'SLS-Hb',
    amr: [1, 25],
    service: 'LAB-HB',
    ranges: [
      { sex: 'M', ageFromDays: ADULT, low: 13, high: 17, criticalLow: 7, criticalHigh: 20 },
      { sex: 'F', ageFromDays: ADULT, low: 12, high: 15, criticalLow: 7, criticalHigh: 20 },
      { ageToDays: ADULT, low: 11, high: 15, criticalLow: 7, criticalHigh: 20 },
    ],
  },
  {
    code: 'WBC',
    name: 'Total leucocyte count',
    department: 'HAEM',
    sampleType: 'WHOLE_BLOOD',
    container: 'EDTA',
    unit: '10³/µL',
    method: 'Impedance',
    ranges: [{ low: 4, high: 11, criticalLow: 2, criticalHigh: 30 }],
  },
  {
    code: 'PLT',
    name: 'Platelet count',
    department: 'HAEM',
    sampleType: 'WHOLE_BLOOD',
    container: 'EDTA',
    unit: '10³/µL',
    decimals: 0,
    method: 'Impedance',
    ranges: [{ low: 150, high: 410, criticalLow: 20, criticalHigh: 1000 }],
  },
  {
    code: 'PT',
    name: 'Prothrombin time',
    department: 'COAG',
    sampleType: 'PLASMA',
    container: 'CITRATE',
    unit: 's',
    method: 'Clotting',
    service: 'LAB-PT-INR',
    ranges: [{ low: 11, high: 13.5, criticalHigh: 30 }],
  },
  {
    code: 'GLU_F',
    name: 'Glucose, fasting',
    department: 'BIOCHEM',
    sampleType: 'PLASMA',
    container: 'FLUORIDE',
    unit: 'mg/dL',
    decimals: 0,
    method: 'GOD-POD',
    amr: [10, 600],
    service: 'LAB-FBS',
    ranges: [{ low: 70, high: 100, criticalLow: 40, criticalHigh: 450 }],
  },
  {
    code: 'GLU_R',
    name: 'Glucose, random',
    department: 'BIOCHEM',
    sampleType: 'PLASMA',
    container: 'FLUORIDE',
    unit: 'mg/dL',
    decimals: 0,
    method: 'GOD-POD',
    amr: [10, 600],
    service: 'LAB-RBS',
    ranges: [{ low: 70, high: 140, criticalLow: 40, criticalHigh: 450 }],
  },
  {
    code: 'UREA',
    name: 'Urea',
    department: 'BIOCHEM',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'mg/dL',
    decimals: 0,
    method: 'Urease-GLDH',
    service: 'LAB-UREA',
    ranges: [{ low: 15, high: 40 }],
  },
  {
    code: 'CREAT',
    name: 'Creatinine',
    department: 'BIOCHEM',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'mg/dL',
    decimals: 2,
    method: 'Jaffe',
    service: 'LAB-CREAT',
    ranges: [
      { sex: 'M', low: 0.7, high: 1.3, criticalHigh: 10 },
      { sex: 'F', low: 0.6, high: 1.1, criticalHigh: 10 },
    ],
  },
  {
    code: 'K',
    name: 'Potassium',
    department: 'BIOCHEM',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'mmol/L',
    method: 'ISE',
    ranges: [{ low: 3.5, high: 5.1, criticalLow: 2.8, criticalHigh: 6.2 }],
  },
  {
    code: 'CHOL',
    name: 'Cholesterol, total',
    department: 'BIOCHEM',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'mg/dL',
    decimals: 0,
    method: 'CHOD-PAP',
    ranges: [{ high: 200 }],
  },
  {
    code: 'HDL',
    name: 'HDL cholesterol',
    department: 'BIOCHEM',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'mg/dL',
    decimals: 0,
    method: 'Direct',
    ranges: [{ low: 40 }],
  },
  {
    code: 'TG',
    name: 'Triglycerides',
    department: 'BIOCHEM',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'mg/dL',
    decimals: 0,
    method: 'GPO-PAP',
    ranges: [{ high: 150 }],
  },
  {
    code: 'LDL',
    name: 'LDL cholesterol (calculated)',
    department: 'BIOCHEM',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'mg/dL',
    decimals: 0,
    resultType: 'FORMULA',
    formula: 'CHOL - HDL - TG / 5',
    method: 'Friedewald',
    ranges: [{ high: 100 }],
  },
  {
    code: 'TSH',
    name: 'TSH',
    department: 'IMMUNO',
    sampleType: 'SERUM',
    container: 'SST',
    unit: 'µIU/mL',
    decimals: 2,
    method: 'CLIA',
    service: 'LAB-TSH',
    ranges: [{ low: 0.4, high: 4.5 }],
  },
  {
    code: 'URINE_PROT',
    name: 'Urine protein',
    department: 'CLIN_PATH',
    sampleType: 'URINE',
    container: 'URINE_CUP',
    resultType: 'OPTION',
    options: ['Nil', 'Trace', '1+', '2+', '3+'],
    ranges: [{ text: 'Nil' }],
  },
];
export const LAB_PANELS: { code: string; name: string; service?: string; tests: string[] }[] = [
  { code: 'CBC', name: 'Complete blood count', service: 'LAB-CBC', tests: ['HB', 'WBC', 'PLT'] },
  { code: 'LIPID', name: 'Lipid profile', service: 'LAB-LIPID', tests: ['CHOL', 'HDL', 'TG', 'LDL'] },
];
export const LAB_ANALYZERS: { code: string; name: string; department: 'BIOCHEM' | 'HAEM' }[] = [
  { code: 'CHEM1', name: 'Chemistry analyzer 1', department: 'BIOCHEM' },
  { code: 'HEM1', name: 'Haematology analyzer 1', department: 'HAEM' },
];
