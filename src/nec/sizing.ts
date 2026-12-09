/**
 * Deterministic NEC Sizing Calculators:
 * - Table 310.16 Ampacity + 310.15(B)/(C) Temperature & Bundling Derating + 240.4(D) OCPD Caps
 * - Chapter 9 Conduit Fill (EMT, PVC Sch 40, RMC + 60% Nipple Exception)
 * - Article 314.16 Box Fill (Conductors, 2x Yokes, Clamps, Grounds, Support Fittings)
 * - Article 210.19 / 215.2 Voltage Drop (Single-Phase & Three-Phase)
 * - Article 450.3(B) Commercial Dry-Type Transformer Sizing
 */

import {
  AMBIENT_TEMP_CORRECTION_310_15,
  AMPACITY_TABLE_310_16,
  BOX_FILL_VOLUME_PER_CONDUCTOR,
  type BoxFillGauge,
  type BoxType,
  CONDUIT_INTERNAL_AREA_SQIN,
  CONDUIT_SIZE_ORDER,
  CONDUCTOR_SPECS,
  type ConduitTradeSize,
  type ConductorMaterial,
  type InsulationRating,
  type RacewayType,
  SMALL_CONDUCTOR_OCPD_MAX,
  STANDARD_BOX_VOLUMES_CUIN,
  STANDARD_OCPD_RATINGS,
  WIRE_GAUGE_ORDER,
  type WireGauge,
  clampToBranchWireGauge,
  getBundlingAdjustmentFactor,
  nextStandardOcpd,
  round2,
} from './tables'

// ─── Ampacity & Derating (NEC 310.16 / 310.15 / 240.4(D)) ───────────────────

export type AmpacityInput = {
  wireGauge: WireGauge
  material?: ConductorMaterial
  insulationRating?: InsulationRating
  terminalRating?: '60C' | '75C'
  racewayType?: RacewayType
  ambientTempC?: number
  rooftopExposed?: boolean
  currentCarryingCount?: number
  loadAmps?: number
  continuousLoad?: boolean
  breakerAmps?: number
}

export type AmpacityResult = {
  baseAmpacity90OrRated: number
  terminalCapAmpacity: number
  effectiveAmbientTempC: number
  tempCorrectionFactor: number
  bundlingFactor: number
  deratedAmpacity: number
  finalAllowableAmpacity: number
  maxBreakerAmps: number
  smallConductorCapApplied: boolean
  requiredAmpacity: number
  compliant: boolean
  breakerCompliant: boolean
  recommendedGauge: WireGauge
  recommendedGaugeChecked: WireGauge | null
  requiresParallelConductors: boolean
  notes: string[]
}

export function getAmbientTempFactor(
  tempC: number,
  insulationRating: InsulationRating,
): number {
  for (const band of AMBIENT_TEMP_CORRECTION_310_15) {
    if (tempC <= band.maxTempC) return band[insulationRating]
  }
  return 0
}

export function calculateDeratedAmpacity(input: AmpacityInput): AmpacityResult {
  const material = input.material ?? 'cu'
  const racewayType = input.racewayType ?? 'emt'
  const insulationRating: InsulationRating = input.insulationRating ?? '90C'
  // NEC 334.80: NM-B uses 90°C for derating but final ampacity cannot exceed 60°C column
  const terminalRating: '60C' | '75C' =
    racewayType === 'nm-b' ? '60C' : (input.terminalRating ?? '75C')
  const ambientBase = input.ambientTempC ?? 30
  // Practical NEC rooftop conduit adder (+33°C / +60°F within 7/8" of roof)
  const effectiveAmbientTempC = input.rooftopExposed ? ambientBase + 33 : ambientBase
  const ccc = Math.max(1, input.currentCarryingCount ?? 3)
  const loadAmps = Math.max(0, input.loadAmps ?? 0)
  const requiredAmpacity = round2(input.continuousLoad ? loadAmps * 1.25 : loadAmps)

  const safeGauge = clampToBranchWireGauge(input.wireGauge)
  const row = AMPACITY_TABLE_310_16[material][safeGauge]
  const baseAmpacity = row[insulationRating]
  const terminalCap = row[terminalRating]
  const tempFactor = getAmbientTempFactor(effectiveAmbientTempC, insulationRating)
  const bundlingFactor = getBundlingAdjustmentFactor(ccc)
  const derated = round2(baseAmpacity * tempFactor * bundlingFactor)
  const finalAllowable = round2(Math.min(derated, terminalCap))

  const smallCap = SMALL_CONDUCTOR_OCPD_MAX[material][safeGauge]
  const maxBreaker = maxOcpdForAllowable(material, safeGauge, finalAllowable)
  const smallConductorCapApplied = finalAllowable > 0 && smallCap !== undefined

  const notes: string[] = []
  if (racewayType === 'nm-b') {
    notes.push('NEC 334.80: NM-B derated from 90°C column, capped at 60°C ampacity.')
  }
  if (input.rooftopExposed) {
    notes.push('Rooftop ambient adder (+33°C / +60°F) applied for exposed roof raceway.')
  }
  if (bundlingFactor < 1) {
    notes.push(`NEC Table 310.15(C)(1): ${ccc} current-carrying conductors -> ${Math.round(bundlingFactor * 100)}% adjustment.`)
  }
  if (smallConductorCapApplied) {
    notes.push(`NEC 240.4(D): ${safeGauge} AWG ${material.toUpperCase()} OCPD capped at ${smallCap}A.`)
  }
  if (derated > terminalCap) {
    notes.push(`NEC 110.14(C): ${terminalRating} terminal rating (${terminalCap}A) governs over derated ${derated}A.`)
  }

  const compliant = finalAllowable > 0 && finalAllowable >= requiredAmpacity
  const breakerCompliant =
    input.breakerAmps === undefined || (maxBreaker > 0 && input.breakerAmps <= maxBreaker)
  const recommendedGaugeChecked = recommendWireGaugeChecked({
    ...input,
    loadAmps,
  })
  const requiresParallelConductors = recommendedGaugeChecked === null
  const recommendedGauge = recommendedGaugeChecked ?? '750kcmil'
  if (requiresParallelConductors) {
    notes.push(
      'NEC 310.10(G): No single conductor up to 750kcmil satisfies load/derating/OCPD constraints; parallel conductors are required.',
    )
  }

  return {
    baseAmpacity90OrRated: baseAmpacity,
    terminalCapAmpacity: terminalCap,
    effectiveAmbientTempC,
    tempCorrectionFactor: tempFactor,
    bundlingFactor,
    deratedAmpacity: derated,
    finalAllowableAmpacity: finalAllowable,
    maxBreakerAmps: maxBreaker,
    smallConductorCapApplied,
    requiredAmpacity,
    compliant,
    breakerCompliant,
    recommendedGauge,
    recommendedGaugeChecked,
    requiresParallelConductors,
    notes,
  }
}

function nextStandardOcpdFloor(amps: number): number {
  let best = 0
  for (const r of STANDARD_OCPD_RATINGS) {
    if (r <= amps) best = r
  }
  return best
}

function maxOcpdForAllowable(
  material: ConductorMaterial,
  gauge: WireGauge,
  allowable: number,
): number {
  if (allowable <= 0) return 0
  const smallCap = SMALL_CONDUCTOR_OCPD_MAX[material][gauge]
  if (smallCap !== undefined) {
    return allowable >= smallCap ? smallCap : nextStandardOcpdFloor(allowable)
  }
  return allowable <= 800 ? nextStandardOcpd(allowable) : nextStandardOcpdFloor(allowable)
}

/**
 * Sound NEC 310.16 / 240.4 / 334.80 conductor selector returning `null` when no single
 * conductor up to `750kcmil` satisfies load, ambient/bundling derating, and OCPD limits
 * (matching `PascalCode.NEC.recommendWireGaugeChecked`).
 */
export function recommendWireGaugeChecked(
  input: Omit<AmpacityInput, 'wireGauge'>,
): WireGauge | null {
  const material = input.material ?? 'cu'
  const racewayType = input.racewayType ?? 'emt'
  const insulationRating: InsulationRating = input.insulationRating ?? '90C'
  const terminalRating: '60C' | '75C' =
    racewayType === 'nm-b' ? '60C' : (input.terminalRating ?? '75C')
  const ambientTempC = (input.ambientTempC ?? 30) + (input.rooftopExposed ? 33 : 0)
  const ccc = Math.max(1, input.currentCarryingCount ?? 3)
  const required = round2(Math.max(0, input.loadAmps ?? 0) * (input.continuousLoad ? 1.25 : 1))
  const tempFactor = getAmbientTempFactor(ambientTempC, insulationRating)
  const bundlingFactor = getBundlingAdjustmentFactor(ccc)

  for (const gauge of WIRE_GAUGE_ORDER) {
    const row = AMPACITY_TABLE_310_16[material][gauge]
    if (row[insulationRating] <= 0) continue
    const derated = round2(row[insulationRating] * tempFactor * bundlingFactor)
    const allowable = round2(Math.min(derated, row[terminalRating]))
    if (allowable <= 0 || allowable < required) continue
    if (
      input.breakerAmps !== undefined &&
      maxOcpdForAllowable(material, gauge, allowable) < input.breakerAmps
    ) {
      continue
    }
    return gauge
  }
  return null
}

export function recommendWireGauge(
  input: Omit<AmpacityInput, 'wireGauge'>,
): WireGauge {
  return recommendWireGaugeChecked(input) ?? '750kcmil'
}

// ─── Conduit Fill (NEC Chapter 9 Tables 1, 4, 5) ────────────────────────────

export type ConduitFillInput = {
  conduitType: 'emt' | 'pvc-40' | 'rmc'
  tradeSize: ConduitTradeSize
  conductors: ReadonlyArray<{ gauge: WireGauge; count: number }>
  lengthInches?: number // <= 24" triggers Chapter 9 Note (4) 60% nipple exception
}

export type ConduitFillResult = {
  conduitType: 'emt' | 'pvc-40' | 'rmc'
  tradeSize: ConduitTradeSize
  totalConductorCount: number
  conductorAreaSqIn: number
  conduitInternalAreaSqIn: number
  maxAllowedFillPct: number
  actualFillPct: number
  nippleExceptionApplied: boolean
  compliant: boolean
  recommendedTradeSize: ConduitTradeSize
}

export function calculateConduitFill(input: ConduitFillInput): ConduitFillResult {
  const safeCount = (raw: number): number =>
    Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : 0
  const totalConductorCount = input.conductors.reduce(
    (sum, c) => sum + safeCount(c.count),
    0,
  )
  const rawConductorAreaSqIn = input.conductors.reduce(
    (sum, c) =>
      sum +
      safeCount(c.count) *
        CONDUCTOR_SPECS[clampToBranchWireGauge(c.gauge)].thhnAreaSqIn,
    0,
  )

  const nippleExceptionApplied =
    input.lengthInches !== undefined &&
    Number.isFinite(input.lengthInches) &&
    input.lengthInches > 0 &&
    input.lengthInches <= 24

  let maxAllowedFillPct: number
  if (totalConductorCount === 0) {
    maxAllowedFillPct = 0
  } else if (nippleExceptionApplied) {
    maxAllowedFillPct = 60
  } else if (totalConductorCount === 1) {
    maxAllowedFillPct = 53
  } else if (totalConductorCount === 2) {
    maxAllowedFillPct = 31
  } else {
    maxAllowedFillPct = 40
  }

  const areaTable = CONDUIT_INTERNAL_AREA_SQIN[input.conduitType]
  const conduitInternalAreaSqIn = areaTable[input.tradeSize]
  const rawFillPct =
    conduitInternalAreaSqIn > 0
      ? (rawConductorAreaSqIn / conduitInternalAreaSqIn) * 100
      : 0
  const actualFillPct = round2(rawFillPct)

  let recommendedTradeSize: ConduitTradeSize = '4"'
  for (const size of CONDUIT_SIZE_ORDER) {
    const fill = (rawConductorAreaSqIn / areaTable[size]) * 100
    if (fill <= maxAllowedFillPct) {
      recommendedTradeSize = size
      break
    }
  }

  return {
    conduitType: input.conduitType,
    tradeSize: input.tradeSize,
    totalConductorCount,
    conductorAreaSqIn: Number(rawConductorAreaSqIn.toFixed(4)),
    conduitInternalAreaSqIn,
    maxAllowedFillPct,
    actualFillPct,
    nippleExceptionApplied,
    compliant: rawFillPct <= maxAllowedFillPct,
    recommendedTradeSize,
  }
}

export function minimumConduitSize(input: {
  conduitType: 'emt' | 'pvc-40' | 'rmc' | 'EMT' | 'PVC-40' | 'RMC'
  conductors: ReadonlyArray<{ gauge: WireGauge; count: number }>
  lengthInches?: number
}): ConduitTradeSize | null {
  const normalizedType = input.conduitType.toLowerCase() as 'emt' | 'pvc-40' | 'rmc'
  if (!Object.hasOwn(CONDUIT_INTERNAL_AREA_SQIN, normalizedType)) return null
  const check = calculateConduitFill({
    conduitType: normalizedType,
    tradeSize: '4"',
    conductors: input.conductors,
    lengthInches: input.lengthInches,
  })
  if (check.totalConductorCount === 0) return '1/2"'
  if (!check.compliant) return null
  return check.recommendedTradeSize
}

// ─── Box Fill (NEC Article 314.16) ──────────────────────────────────────────

export type BoxFillInput = {
  boxType?: BoxType
  customBoxVolumeCuIn?: number
  conductors: ReadonlyArray<{ gauge: BoxFillGauge; count: number }>
  deviceYokeCount?: number // 2 volume allowances per yoke based on largest connected conductor
  internalClampCount?: number // 1 allowance total if >= 1 internal clamp
  supportFittingCount?: number // 1 allowance per stud/hickey
  equipmentGroundCount?: number // 1 allowance for up to 4 EGCs + 0.25 per additional EGC (NEC 2020/2023 314.16(B)(5))
  largestGroundGauge?: BoxFillGauge
}

export type BoxFillResult = {
  boxLabel: string
  boxVolumeCuIn: number
  conductorVolumeCuIn: number
  deviceVolumeCuIn: number
  clampVolumeCuIn: number
  fittingVolumeCuIn: number
  groundVolumeCuIn: number
  totalRequiredCuIn: number
  utilizationPct: number
  compliant: boolean
  recommendedBoxType: BoxType
}

const BOX_GAUGE_ORDER: readonly BoxFillGauge[] = ['18', '16', '14', '12', '10', '8', '6']

function largestGaugeOf(gauges: readonly BoxFillGauge[]): BoxFillGauge {
  if (gauges.length === 0) return '14'
  let maxIdx = 0
  for (const g of gauges) {
    const idx = BOX_GAUGE_ORDER.indexOf(g)
    if (idx > maxIdx) maxIdx = idx
  }
  return BOX_GAUGE_ORDER[maxIdx]!
}

export function calculateBoxFill(input: BoxFillInput): BoxFillResult {
  const boxEntry = input.boxType ? STANDARD_BOX_VOLUMES_CUIN[input.boxType] : undefined
  const boxVolumeCuIn = input.customBoxVolumeCuIn ?? boxEntry?.volumeCuIn ?? 18.0
  const boxLabel =
    input.customBoxVolumeCuIn !== undefined
      ? `Custom Box (${input.customBoxVolumeCuIn} cu in)`
      : (boxEntry?.label ?? 'Single-Gang Standard (18 cu in)')

  let conductorVolume = 0
  const presentGauges: BoxFillGauge[] = []
  for (const c of input.conductors) {
    if (c.count <= 0) continue
    presentGauges.push(c.gauge)
    conductorVolume += c.count * BOX_FILL_VOLUME_PER_CONDUCTOR[c.gauge]
  }

  const largest = largestGaugeOf(presentGauges)
  const largestVol = BOX_FILL_VOLUME_PER_CONDUCTOR[largest]

  // NEC 314.16(B)(4): 2 volume allowances per device yoke
  const deviceVolume = Math.max(0, input.deviceYokeCount ?? 0) * 2 * largestVol
  // NEC 314.16(B)(2): 1 volume allowance total for all internal cable clamps
  const clampVolume = (input.internalClampCount ?? 0) > 0 ? largestVol : 0
  // NEC 314.16(B)(3): 1 volume allowance per luminaire stud or hickey
  const fittingVolume = Math.max(0, input.supportFittingCount ?? 0) * largestVol
  // NEC 2020/2023 314.16(B)(5): 1 allowance for up to 4 EGCs + 0.25 per additional EGC
  const egcCount = Math.max(0, input.equipmentGroundCount ?? 0)
  const egcVolUnit = BOX_FILL_VOLUME_PER_CONDUCTOR[input.largestGroundGauge ?? largest]
  const groundVolume =
    egcCount === 0 ? 0 : egcCount <= 4 ? egcVolUnit : egcVolUnit * (1 + (egcCount - 4) * 0.25)

  const totalRequired = round2(
    conductorVolume + deviceVolume + clampVolume + fittingVolume + groundVolume,
  )
  const utilizationPct = boxVolumeCuIn > 0 ? round2((totalRequired / boxVolumeCuIn) * 100) : 0

  const sortedBoxes = (Object.entries(STANDARD_BOX_VOLUMES_CUIN) as [BoxType, { volumeCuIn: number }][]).sort(
    (a, b) => a[1].volumeCuIn - b[1].volumeCuIn,
  )
  let recommendedBoxType: BoxType = sortedBoxes[sortedBoxes.length - 1]![0]
  for (const [bType, spec] of sortedBoxes) {
    if (spec.volumeCuIn >= totalRequired) {
      recommendedBoxType = bType
      break
    }
  }

  return {
    boxLabel,
    boxVolumeCuIn,
    conductorVolumeCuIn: round2(conductorVolume),
    deviceVolumeCuIn: round2(deviceVolume),
    clampVolumeCuIn: round2(clampVolume),
    fittingVolumeCuIn: round2(fittingVolume),
    groundVolumeCuIn: round2(groundVolume),
    totalRequiredCuIn: totalRequired,
    utilizationPct,
    compliant: boxVolumeCuIn > 0 && totalRequired <= boxVolumeCuIn,
    recommendedBoxType,
  }
}

// ─── Voltage Drop (NEC 210.19 / 215.2 Informational Notes) ──────────────────

export type VoltageDropInput = {
  wireGauge: WireGauge
  material?: ConductorMaterial
  loadAmps: number
  oneWayLengthFt: number
  voltage: number // e.g., 120, 208, 240, 277, 480
  phases: 1 | 3
  maxDropPct?: number // default 3% branch (use 5% combined)
}

export type VoltageDropResult = {
  voltageDropVolts: number
  voltageDropPct: number
  maxAllowedPct: number
  compliant: boolean
  recommendedGauge: WireGauge
}

export function calculateVoltageDrop(input: VoltageDropInput): VoltageDropResult {
  const material = input.material ?? 'cu'
  const maxDropPct = input.maxDropPct ?? 3.0
  const kFactor = input.phases === 3 ? Math.sqrt(3) : 2
  const loadAmps = Number.isFinite(input.loadAmps) ? Math.max(0, input.loadAmps) : 0
  const oneWayLengthFt = Number.isFinite(input.oneWayLengthFt) ? Math.max(0, input.oneWayLengthFt) : 0
  const voltage = Number.isFinite(input.voltage) && input.voltage > 0 ? input.voltage : 0

  const computeDropFor = (gauge: WireGauge): { volts: number; pct: number; rawPct: number } => {
    const spec = CONDUCTOR_SPECS[clampToBranchWireGauge(gauge)]
    const rPerKft = material === 'cu' ? spec.ohmsPerKftCu : spec.ohmsPerKftAl
    const volts = (kFactor * rPerKft * loadAmps * oneWayLengthFt) / 1000
    const rawPct = voltage > 0 ? (volts / voltage) * 100 : 0
    return { volts: round2(volts), pct: round2(rawPct), rawPct }
  }

  const current = computeDropFor(input.wireGauge)
  let recommendedGauge: WireGauge = voltage > 0 ? '750kcmil' : clampToBranchWireGauge(input.wireGauge)
  if (voltage > 0) {
    for (const gauge of WIRE_GAUGE_ORDER) {
      if (material === 'al' && gauge === '14') continue
      if (computeDropFor(gauge).rawPct <= maxDropPct) {
        recommendedGauge = gauge
        break
      }
    }
  }

  return {
    voltageDropVolts: current.volts,
    voltageDropPct: current.pct,
    maxAllowedPct: maxDropPct,
    compliant: voltage > 0 && current.rawPct <= maxDropPct,
    recommendedGauge,
  }
}

// ─── Commercial Dry-Type Transformer Sizing (NEC Article 450.3(B)) ──────────

export type TransformerSizingResult = {
  kvaRating: number
  primaryVoltage: number
  secondaryVoltage: number
  primaryFla: number
  secondaryFla: number
  maxPrimaryOcpdAmps: number
  maxSecondaryOcpdAmps: number
  recommendedPrimaryCuGauge: WireGauge
  recommendedSecondaryCuGauge: WireGauge
}

export function calculateTransformerSizing(
  kvaRating: number,
  primaryVoltage = 480,
  secondaryVoltage = 208,
): TransformerSizingResult {
  const safeKva = Number.isFinite(kvaRating) ? Math.max(0, kvaRating) : 0
  const safePrimaryV = Number.isFinite(primaryVoltage) && primaryVoltage > 0 ? primaryVoltage : 480
  const safeSecondaryV =
    Number.isFinite(secondaryVoltage) && secondaryVoltage > 0 ? secondaryVoltage : 208

  const rawPrimaryFla = (safeKva * 1000) / (safePrimaryV * Math.sqrt(3))
  const rawSecondaryFla = (safeKva * 1000) / (safeSecondaryV * Math.sqrt(3))
  const primaryFla = round2(rawPrimaryFla)
  const secondaryFla = round2(rawSecondaryFla)
  // NEC Table 450.3(B) <= 1000V with primary & secondary protection: 125% primary (next standard size), 125% secondary
  const maxPrimaryOcpdAmps = nextStandardOcpd(rawPrimaryFla * 1.25)
  const maxSecondaryOcpdAmps = nextStandardOcpd(rawSecondaryFla * 1.25)
  const recommendedPrimaryCuGauge = recommendWireGauge({
    material: 'cu',
    loadAmps: rawPrimaryFla,
    continuousLoad: true,
    terminalRating: '75C',
  })
  // NEC 240.21(C): transformer secondary conductors must have ampacity >= secondary OCPD rating
  const recommendedSecondaryCuGauge = recommendWireGauge({
    material: 'cu',
    loadAmps: maxSecondaryOcpdAmps,
    continuousLoad: false,
    terminalRating: '75C',
  })

  return {
    kvaRating: safeKva,
    primaryVoltage: safePrimaryV,
    secondaryVoltage: safeSecondaryV,
    primaryFla,
    secondaryFla,
    maxPrimaryOcpdAmps,
    maxSecondaryOcpdAmps,
    recommendedPrimaryCuGauge,
    recommendedSecondaryCuGauge,
  }
}
