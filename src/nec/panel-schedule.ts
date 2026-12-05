/**
 * Deterministic Panelboard Schedule (1-Phase L1/L2 & 3-Phase A/B/C) & Electrical Material Takeoff.
 * Pure TypeScript — zero React, Three.js, or LLM dependencies.
 */

import { applyCallerInjectedPartsToFragment } from '@kruschdev/pascal-mep-kernel/bom'
import type { CallerInjectedPart, PascalBomFragment } from '@kruschdev/pascal-mep-kernel/bom'
import type { SceneNodeLike } from './load-calc'
import {
  BOX_UNIT_PRICES_USD,
  CONDUIT_STICK_PRICES_USD,
  DEFAULT_LABOR_RATE_USD,
  DEVICE_UNIT_PRICES_USD,
  type ElectricalBomCategory,
  type ElectricalBomLineItem,
  type ElectricalPricingOptions,
  type ElectricalPricingSummary,
  estimateBreakerPriceUsd,
  estimatePanelPriceUsd,
  estimateTransformerPriceUsd,
  estimateWireUnitPricePerFtUsd,
  toElectricalPascalBom,
} from './pricing'
import { polylineLengthM, type Vec3 } from './routing'
import {
  type ConduitTradeSize,
  METERS_TO_FEET,
  type OccupancyType,
  type RacewayType,
  type VoltageSystem,
  WIRE_GAUGE_ORDER,
  type WireGauge,
  clampToBranchWireGauge,
  formatWireGauge,
  getVoltageLineToLine,
  getVoltageLineToNeutral,
  isNonConsumingSupplyDeviceKind,
  isThreePhaseSystem,
  round2,
  sanitizeCsvCell,
  usesSeparateRoughInBox,
} from './tables'

export type PanelSlotEntry = {
  circuitNumber: number
  description: string
  poles: 1 | 2 | 3
  breakerAmps: number
  wireGauge: WireGauge
  loadVa: number
  continuous: boolean
  protection: ('AFCI' | 'GFCI')[]
  deviceIds: string[]
  isContinuation?: boolean
}

export type PanelScheduleRow = {
  leftCircuit: number
  left: PanelSlotEntry | null
  phaseLabel: 'L1' | 'L2' | 'A' | 'B' | 'C'
  right: PanelSlotEntry | null
  rightCircuit: number
}

export type PanelSlotConflict = {
  slot: number
  existingDeviceIds: string[]
  conflictingDeviceIds: string[]
}

export type PanelOverflowCircuit = {
  circuitNumber: number
  poles: 1 | 2 | 3
  deviceIds: string[]
}

export type PanelSchedule = {
  panelId: string
  panelName: string
  occupancy: OccupancyType
  voltageSystem: VoltageSystem
  busRatingAmps: number
  mainBreakerAmps: number
  mainType: 'main-breaker' | 'mlo'
  spaces: number
  usedSpaces: number
  spareSpaces: number
  rows: PanelScheduleRow[]
  phaseVa: { A: number; B: number; C?: number }
  phaseAmps: { A: number; B: number; C?: number }
  totalConnectedVa: number
  totalLineAmps: number
  utilizationPct: number
  imbalancePct: number
  slotConflicts: PanelSlotConflict[]
  overflowCircuits: PanelOverflowCircuit[]
}

export type ElectricalTakeoff = {
  wireByGauge: Record<string, { feet: number; rolls: number; rollSizeFt: number }>
  conduitByTypeAndSize: Record<string, { feet: number; sticks10Ft: number }>
  boxesByType: Record<string, number>
  breakersBySpec: Record<string, number>
  panelCount: number
  transformerCount: number
  deviceCount: number
  totalWireFt: number
  stapleBoxes: number
  wireNutBags: number
  pricing: ElectricalPricingSummary
}

const WIRE_ROLL_SIZES: Partial<Record<WireGauge, number>> = {
  '14': 250,
  '12': 250,
  '10': 125,
  '8': 125,
  '6': 125,
}

function normalizePanelSpaces(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : 40
  return Math.min(84, Math.max(4, Math.ceil(n / 2) * 2))
}

function resolveVoltageSystem(raw: unknown): VoltageSystem {
  return raw === '120/208V-3P' || raw === '277/480V-3P' ? raw : '120/240V-1P'
}

function effectivePoles(rawPoles: unknown, threePhase: boolean): 1 | 2 | 3 {
  if (rawPoles === 3) return threePhase ? 3 : 2
  return rawPoles === 2 ? 2 : 1
}

function defaultCuGaugeForBreakerAmps(breakerAmps: number): WireGauge {
  if (breakerAmps <= 15) return '14'
  if (breakerAmps <= 20) return '12'
  if (breakerAmps <= 30) return '10'
  if (breakerAmps <= 40) return '8'
  if (breakerAmps <= 55) return '6'
  if (breakerAmps <= 70) return '4'
  if (breakerAmps <= 85) return '3'
  if (breakerAmps <= 95) return '2'
  if (breakerAmps <= 110) return '1'
  if (breakerAmps <= 125) return '1/0'
  if (breakerAmps <= 150) return '2/0'
  if (breakerAmps <= 175) return '3/0'
  if (breakerAmps <= 200) return '4/0'
  if (breakerAmps <= 250) return '250kcmil'
  if (breakerAmps <= 300) return '350kcmil'
  if (breakerAmps <= 400) return '500kcmil'
  return '750kcmil'
}

function phaseForRowIndex(rowIndex: number, threePhase: boolean): 'L1' | 'L2' | 'A' | 'B' | 'C' {
  if (threePhase) {
    const phases = ['A', 'B', 'C'] as const
    return phases[rowIndex % 3]!
  }
  return rowIndex % 2 === 0 ? 'L1' : 'L2'
}

function occupiedSlotsOf(
  devices: readonly SceneNodeLike[],
  panelId?: string,
  threePhase = true,
): Set<number> {
  const occupied = new Set<number>()
  for (const dev of devices) {
    if (panelId && dev.panelId !== panelId) continue
    const rawCkt =
      typeof dev.circuitNumber === 'number' && Number.isFinite(dev.circuitNumber) && dev.circuitNumber >= 1
        ? Math.floor(dev.circuitNumber)
        : 0
    if (rawCkt <= 0) continue
    const poles = effectivePoles(dev.poles, threePhase)
    for (let p = 0; p < poles; p++) {
      occupied.add(rawCkt + p * 2)
    }
  }
  return occupied
}

function inferRunOccupiedPoles(
  r: SceneNodeLike,
  threePhase: boolean,
  vLN: number,
  devicesById?: ReadonlyMap<string, SceneNodeLike>,
): 1 | 2 | 3 {
  if (r.poles === 3) return threePhase ? 3 : 2
  if (r.poles === 2) return 2
  if (r.poles === 1) return 1
  if (r.phases === 3) return threePhase ? 3 : 2
  const targetId = typeof r.targetDeviceId === 'string' ? r.targetDeviceId : undefined
  const targetDev = targetId && devicesById ? devicesById.get(targetId) : undefined
  if (targetDev) {
    return effectivePoles(targetDev.poles, threePhase)
  }
  if (typeof r.voltage === 'number' && r.voltage > vLN + 20) {
    if (threePhase && r.currentCarryingCount === 3) return 3
    return 2
  }
  return 1
}

/**
 * Find the lowest free starting slot (`1..spaces`) on `panel` whose full multi-pole span
 * (`ckt, ckt+2, ..., ckt+(poles-1)*2`) does not collide with any existing circuit or exceed `spaces`.
 */
export function findNextFreePanelCircuit(
  panel: SceneNodeLike | null | undefined,
  existingDevices: readonly SceneNodeLike[],
  poles: 1 | 2 | 3 = 1,
  existingRunsOrOccupied?: readonly SceneNodeLike[] | ReadonlySet<number>,
): number {
  const maxSpaces = normalizePanelSpaces(panel?.spaces)
  const voltageSystem = resolveVoltageSystem(panel?.voltageSystem)
  const threePhase = isThreePhaseSystem(voltageSystem)
  const vLN = getVoltageLineToNeutral(voltageSystem)
  const clampedPoles = effectivePoles(poles, threePhase)
  const occupied = occupiedSlotsOf(existingDevices, panel?.id, threePhase)
  if (existingRunsOrOccupied instanceof Set) {
    for (const slot of existingRunsOrOccupied) {
      if (typeof slot === 'number' && slot >= 1) occupied.add(Math.floor(slot))
    }
  } else if (Array.isArray(existingRunsOrOccupied)) {
    const devMap = new Map<string, SceneNodeLike>()
    for (const d of existingDevices) devMap.set(d.id, d)
    for (const r of existingRunsOrOccupied) {
      if (panel?.id && r.panelId && r.panelId !== panel.id) continue
      const rawCkt =
        typeof r.circuitNumber === 'number' && Number.isFinite(r.circuitNumber) && r.circuitNumber >= 1
          ? Math.floor(r.circuitNumber)
          : 0
      if (rawCkt <= 0) continue
      const rPoles = inferRunOccupiedPoles(r, threePhase, vLN, devMap)
      for (let p = 0; p < rPoles; p++) occupied.add(rawCkt + p * 2)
    }
  }
  for (let ckt = 1; ckt <= maxSpaces; ckt++) {
    let fits = true
    for (let p = 0; p < clampedPoles; p++) {
      const slot = ckt + p * 2
      if (slot > maxSpaces || occupied.has(slot)) {
        fits = false
        break
      }
    }
    if (fits) return ckt
  }
  return maxSpaces + 1
}

export function buildPanelSchedule(
  panel: SceneNodeLike,
  devices: readonly SceneNodeLike[],
  runs: readonly SceneNodeLike[] = [],
): PanelSchedule {
  const occupancy: OccupancyType = panel.occupancy === 'commercial' ? 'commercial' : 'residential'
  const voltageSystem = resolveVoltageSystem(panel.voltageSystem)
  const threePhase = isThreePhaseSystem(voltageSystem)
  const busRatingAmps = typeof panel.busRatingAmps === 'number' ? panel.busRatingAmps : 200
  const mainBreakerAmps = typeof panel.mainBreakerAmps === 'number' ? panel.mainBreakerAmps : busRatingAmps
  const mainType = panel.mainType === 'mlo' ? 'mlo' : 'main-breaker'
  const spaces = normalizePanelSpaces(panel.spaces)

  const panelDevices = devices.filter((d) => d.panelId === panel.id)
  const panelRuns = runs.filter((r) => r.panelId === panel.id)

  // Group explicit circuits first; assign unassigned devices (`circuitNumber <= 0`) to non-colliding slots
  const grouped = new Map<number, SceneNodeLike[]>()
  const explicitOccupied = occupiedSlotsOf(panelDevices, panel.id, threePhase)
  const maxAutoSlot = Math.max(spaces, 84) + panelDevices.length * 2
  const allocateFreeSlot = (poles: 1 | 2 | 3): number => {
    for (let candidate = 1; candidate <= maxAutoSlot; candidate++) {
      let free = true
      for (let p = 0; p < poles; p++) {
        if (explicitOccupied.has(candidate + p * 2)) {
          free = false
          break
        }
      }
      if (free) {
        for (let p = 0; p < poles; p++) explicitOccupied.add(candidate + p * 2)
        return candidate
      }
    }
    return maxAutoSlot + 1
  }

  for (const dev of panelDevices) {
    const rawCkt =
      typeof dev.circuitNumber === 'number' && Number.isFinite(dev.circuitNumber) && dev.circuitNumber >= 1
        ? Math.floor(dev.circuitNumber)
        : 0
    const poles = effectivePoles(dev.poles, threePhase)
    const ckt = rawCkt > 0 ? rawCkt : allocateFreeSlot(poles)
    const list = grouped.get(ckt) ?? []
    list.push(dev)
    grouped.set(ckt, list)
  }

  const slotMap = new Map<number, PanelSlotEntry>()
  const slotConflicts: PanelSlotConflict[] = []
  const overflowCircuits: PanelOverflowCircuit[] = []

  const sortedCircuits = Array.from(grouped.entries()).sort((a, b) => a[0] - b[0])

  for (const [ckt, devs] of sortedCircuits) {
    const first = devs[0]!
    // R6-BUG-05: Aggregate across ALL devices sharing a circuit (never rely solely on devs[0])
    const maxPoleNum = Math.max(
      ...devs.map((d) => effectivePoles(d.poles, threePhase)),
    )
    const poles: 1 | 2 | 3 = threePhase
      ? (maxPoleNum === 3 ? 3 : maxPoleNum === 2 ? 2 : 1)
      : maxPoleNum >= 2
        ? 2
        : 1
    const breakerAmps = Math.max(
      ...devs.map((d) => (typeof d.breakerAmps === 'number' && d.breakerAmps > 0 ? d.breakerAmps : 20)),
    )
    const cktRuns = panelRuns.filter(
      (r) => typeof r.circuitNumber === 'number' && Math.floor(r.circuitNumber) === ckt,
    )
    const allGauges: WireGauge[] = []
    for (const r of cktRuns) {
      if (typeof r.wireGauge === 'string') allGauges.push(clampToBranchWireGauge(r.wireGauge))
    }
    for (const d of devs) {
      if (typeof d.wireGauge === 'string') allGauges.push(clampToBranchWireGauge(d.wireGauge))
    }
    // Use the smallest (most restrictive) conductor gauge on the circuit so thin wire is never masked
    const wireGauge: WireGauge =
      allGauges.length > 0
        ? allGauges.reduce((minG, g) =>
            WIRE_GAUGE_ORDER.indexOf(g) < WIRE_GAUGE_ORDER.indexOf(minG) ? g : minG,
          )
        : defaultCuGaugeForBreakerAmps(breakerAmps)

    const totalVa = devs.reduce(
      (sum, d) =>
        sum +
        (isNonConsumingSupplyDeviceKind(d.deviceKind)
          ? 0
          : typeof d.loadVa === 'number'
            ? Math.max(0, d.loadVa)
            : 180),
      0,
    )
    const continuous = devs.some((d) => d.continuous === true)
    const protectionSet = new Set<'AFCI' | 'GFCI'>()
    for (const d of devs) {
      if (d.afciProtected === true || d.deviceKind === 'afci') protectionSet.add('AFCI')
      if (
        d.gfciProtected === true ||
        d.deviceKind === 'gfci' ||
        d.deviceKind === 'weatherproof-gfci'
      ) {
        protectionSet.add('GFCI')
      }
    }
    const smokeDevs = devs.filter((d) => d.deviceKind === 'smoke-co')
    const lightDevs = devs.filter(
      (d) =>
        d.deviceKind === 'luminaire' ||
        d.deviceKind === 'switch-1p' ||
        d.deviceKind === 'switch-3way' ||
        d.deviceKind === 'dimmer',
    )
    const label =
      smokeDevs.length > 0 && lightDevs.length > 0
        ? `Smoke/CO Alarms & Lighting (${smokeDevs.length} alarms + ${lightDevs.length} lighting)`
        : smokeDevs.length > 0 && smokeDevs.length === devs.length
          ? `Smoke/CO Alarms (${smokeDevs.length} interconnected)`
          : devs.length === 1
            ? (typeof first.name === 'string' && first.name) || String(first.deviceKind ?? 'Circuit')
            : `${String(first.name ?? first.deviceKind ?? 'Branch')} (${devs.length} devices)`

    const devIds = devs.map((d) => d.id)
    const maxPoleSlot = ckt + (poles - 1) * 2
    if (maxPoleSlot > spaces) {
      overflowCircuits.push({ circuitNumber: ckt, poles, deviceIds: devIds })
      continue
    }

    // Validate all pole slots atomically before inserting any poles into slotMap
    let hasConflict = false
    for (let p = 0; p < poles; p++) {
      const targetSlot = ckt + p * 2
      const existing = slotMap.get(targetSlot)
      if (existing) {
        hasConflict = true
        slotConflicts.push({
          slot: targetSlot,
          existingDeviceIds: existing.deviceIds,
          conflictingDeviceIds: devIds,
        })
      }
    }
    if (hasConflict) continue

    const entry: PanelSlotEntry = {
      circuitNumber: ckt,
      description: label,
      poles,
      breakerAmps,
      wireGauge,
      loadVa: Math.round(totalVa),
      continuous,
      protection: Array.from(protectionSet),
      deviceIds: devIds,
    }

    slotMap.set(ckt, entry)

    // Multi-pole breakers occupy consecutive odd or even slots (+2 per additional pole)
    for (let p = 1; p < poles; p++) {
      const contCkt = ckt + p * 2
      slotMap.set(contCkt, {
        ...entry,
        circuitNumber: contCkt,
        description: `↳ ${label} (Pole ${p + 1}/${poles})`,
        loadVa: 0,
        isContinuation: true,
      })
    }
  }

  const vLN = getVoltageLineToNeutral(voltageSystem)
  const vLL = getVoltageLineToLine(voltageSystem)

  const phaseVa = { A: 0, B: 0, C: threePhase ? 0 : undefined as number | undefined }
  const rawPhaseAmps = { A: 0, B: 0, C: threePhase ? 0 : undefined as number | undefined }
  const rows: PanelScheduleRow[] = []
  const rowCount = spaces / 2

  const addLoadToPhases = (slot: PanelSlotEntry, startRowIdx: number) => {
    if (slot.isContinuation || slot.loadVa <= 0) return
    const vaPerPole = slot.loadVa / slot.poles
    // Exact line current per pole:
    // - 1-pole: VA / V_LN
    // - 2-pole line-to-line (240V 1Φ or 208V/480V 3Φ wye): VA / V_LL on each of the 2 connected phases
    // - 3-pole balanced 3Φ: VA / (V_LL * sqrt(3)) on each of phases A, B, C
    const ampsPerPole =
      slot.poles === 1
        ? slot.loadVa / vLN
        : slot.poles === 2
          ? slot.loadVa / vLL
          : slot.loadVa / (vLL * Math.sqrt(3))

    for (let p = 0; p < slot.poles; p++) {
      const ph = phaseForRowIndex(startRowIdx + p, threePhase)
      if (ph === 'L1' || ph === 'A') {
        phaseVa.A += vaPerPole
        rawPhaseAmps.A += ampsPerPole
      } else if (ph === 'L2' || ph === 'B') {
        phaseVa.B += vaPerPole
        rawPhaseAmps.B += ampsPerPole
      } else if (ph === 'C' && phaseVa.C !== undefined && rawPhaseAmps.C !== undefined) {
        phaseVa.C += vaPerPole
        rawPhaseAmps.C += ampsPerPole
      }
    }
  }

  for (let r = 0; r < rowCount; r++) {
    const leftCkt = r * 2 + 1
    const rightCkt = r * 2 + 2
    const left = slotMap.get(leftCkt) ?? null
    const right = slotMap.get(rightCkt) ?? null
    if (left) addLoadToPhases(left, r)
    if (right) addLoadToPhases(right, r)

    rows.push({
      leftCircuit: leftCkt,
      left,
      phaseLabel: phaseForRowIndex(r, threePhase),
      right,
      rightCircuit: rightCkt,
    })
  }

  const phaseAmps = {
    A: round2(rawPhaseAmps.A),
    B: round2(rawPhaseAmps.B),
    C: rawPhaseAmps.C !== undefined ? round2(rawPhaseAmps.C) : undefined,
  }

  const totalConnectedVa = Math.round(phaseVa.A + phaseVa.B + (phaseVa.C ?? 0))
  const totalLineAmps = round2(
    threePhase ? totalConnectedVa / (vLL * Math.sqrt(3)) : totalConnectedVa / vLL,
  )
  const governingAmps = Math.max(totalLineAmps, phaseAmps.A, phaseAmps.B, phaseAmps.C ?? 0)
  const effectiveRating = mainType === 'main-breaker' ? Math.min(busRatingAmps, mainBreakerAmps) : busRatingAmps
  const utilizationPct = effectiveRating > 0 ? round2((governingAmps / effectiveRating) * 100) : 0

  const phaseValues = threePhase ? [phaseVa.A, phaseVa.B, phaseVa.C ?? 0] : [phaseVa.A, phaseVa.B]
  const maxPh = Math.max(...phaseValues)
  const minPh = Math.min(...phaseValues)
  const imbalancePct = maxPh > 0 ? round2(((maxPh - minPh) / maxPh) * 100) : 0

  const usedSpaces = Array.from(slotMap.keys()).filter((k) => k <= spaces).length
  return {
    panelId: panel.id,
    panelName: (typeof panel.name === 'string' && panel.name) || panel.id,
    occupancy,
    voltageSystem,
    busRatingAmps,
    mainBreakerAmps,
    mainType,
    spaces,
    usedSpaces,
    spareSpaces: Math.max(0, spaces - usedSpaces),
    rows,
    phaseVa: {
      A: Math.round(phaseVa.A),
      B: Math.round(phaseVa.B),
      ...(phaseVa.C !== undefined ? { C: Math.round(phaseVa.C) } : {}),
    },
    phaseAmps,
    totalConnectedVa,
    totalLineAmps,
    utilizationPct,
    imbalancePct,
    slotConflicts,
    overflowCircuits,
  }
}

export function formatPanelScheduleCsv(schedule: PanelSchedule): string {
  const header =
    'Left Ckt,Left Description,Left Poles,Left Breaker (A),Left Wire,Left VA,Phase,Right VA,Right Wire,Right Breaker (A),Right Poles,Right Description,Right Ckt'
  const lines = [header]
  for (const row of schedule.rows) {
    const l = row.left
    const r = row.right
    lines.push(
      [
        row.leftCircuit,
        l ? sanitizeCsvCell(l.description) : 'SPARE',
        l ? l.poles : '',
        l ? l.breakerAmps : '',
        l ? formatWireGauge(l.wireGauge) : '',
        l ? l.loadVa : 0,
        row.phaseLabel,
        r ? r.loadVa : 0,
        r ? formatWireGauge(r.wireGauge) : '',
        r ? r.breakerAmps : '',
        r ? r.poles : '',
        r ? sanitizeCsvCell(r.description) : 'SPARE',
        row.rightCircuit,
      ].join(','),
    )
  }
  return lines.join('\n')
}

export function buildElectricalTakeoff(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  pricingOptions: ElectricalPricingOptions = {},
): ElectricalTakeoff {
  const all = Object.entries(nodes).map(([k, n]) =>
    typeof n.id === 'string' && n.id.trim().length > 0 ? n : { ...n, id: k },
  )
  const panels = all.filter((n) => n.type === 'electrical:panel')
  const devices = all.filter((n) => n.type === 'electrical:device')
  const runs = all.filter((n) => n.type === 'electrical:conduit-run')
  const transformers = all.filter((n) => n.type === 'electrical:transformer')

  const wireFeetByGauge: Record<string, number> = Object.create(null)
  const wireNodeIdsByKey: Record<string, string[]> = Object.create(null)
  const conduitFeet: Record<string, number> = Object.create(null)
  const conduitRunCountByKey: Record<string, number> = Object.create(null)
  const conduitNodeIdsByKey: Record<string, string[]> = Object.create(null)
  const boxesByType: Record<string, number> = Object.create(null)
  const boxNodeIdsByType: Record<string, string[]> = Object.create(null)
  const devicesByKind: Record<string, { count: number; occupancy: string }> = Object.create(null)
  const deviceNodeIdsByKind: Record<string, string[]> = Object.create(null)
  const breakersBySpec: Record<string, number> = Object.create(null)
  const breakerNodeIdsBySpec: Record<string, string[]> = Object.create(null)

  const pushNodeId = (bucket: Record<string, string[]>, key: string, rawId: unknown) => {
    if (typeof rawId !== 'string') return
    const trimmed = rawId.trim()
    if (trimmed.length === 0) return
    const list = bucket[key]
    if (!list) {
      bucket[key] = [trimmed]
    } else if (!list.includes(trimmed)) {
      list.push(trimmed)
    }
  }

  for (const run of runs) {
    const path = Array.isArray(run.path) ? (run.path as Vec3[]) : []
    const lenFt = polylineLengthM(path) * METERS_TO_FEET
    if (lenFt <= 0) continue

    const raceway: RacewayType =
      typeof run.racewayType === 'string' ? (run.racewayType as RacewayType) : 'emt'
    const tradeSize: ConduitTradeSize =
      typeof run.tradeSize === 'string' ? (run.tradeSize as ConduitTradeSize) : '3/4"'
    const gauge: WireGauge = clampToBranchWireGauge(
      typeof run.wireGauge === 'string' ? run.wireGauge : undefined,
      '12',
    )
    const conductors = typeof run.totalConductorCount === 'number' ? Math.max(2, run.totalConductorCount) : 3

    // For cables (NM-B/MC) footage is cable length; for conduit (EMT/PVC/RMC) conductor footage is length * conductor count
    const isCable = raceway === 'nm-b' || raceway === 'mc'
    const matTag = run.conductorMaterial === 'al' ? 'AL' : 'CU'
    const formattedGauge = formatWireGauge(gauge)
    const wireKey = isCable
      ? `${raceway.toUpperCase()} ${matTag} ${formattedGauge}`
      : `${matTag === 'AL' ? 'XHHW AL' : 'THHN CU'} ${formattedGauge}`
    wireFeetByGauge[wireKey] = (wireFeetByGauge[wireKey] ?? 0) + (isCable ? lenFt : lenFt * conductors)
    pushNodeId(wireNodeIdsByKey, wireKey, run.id)

    if (!isCable) {
      const cKey = `${tradeSize} ${raceway.toUpperCase()}`
      conduitFeet[cKey] = (conduitFeet[cKey] ?? 0) + lenFt
      conduitRunCountByKey[cKey] = (conduitRunCountByKey[cKey] ?? 0) + 1
      pushNodeId(conduitNodeIdsByKey, cKey, run.id)
    }
  }

  // R6-BUG-05: Aggregate breaker specs across ALL devices sharing (panelId, circuitNumber)
  const panelById = new Map<string, SceneNodeLike>(panels.map((p) => [p.id, p]))
  const circuitBreakerMap = new Map<
    string,
    { poles: 1 | 2 | 3; amps: number; afci: boolean; gfci: boolean; nodeIds: string[] }
  >()
  for (const dev of devices) {
    const dKind = typeof dev.deviceKind === 'string' ? dev.deviceKind : 'duplex'
    if (usesSeparateRoughInBox(dKind)) {
      const bType = typeof dev.boxType === 'string' ? dev.boxType : 'single-gang-standard'
      boxesByType[bType] = (boxesByType[bType] ?? 0) + 1
      pushNodeId(boxNodeIdsByType, bType, dev.id)
    }
    const occ = dev.occupancy === 'commercial' ? 'commercial' : 'residential'
    const dKey = `${dKind}:${occ}`
    const prev = devicesByKind[dKey]
    devicesByKind[dKey] = { count: (prev?.count ?? 0) + 1, occupancy: occ }
    pushNodeId(deviceNodeIdsByKind, dKey, dev.id)

    const explicitPanelId =
      typeof dev.panelId === 'string' && dev.panelId.length > 0 ? dev.panelId : null
    const panelId = explicitPanelId ?? 'unassigned'
    const ckt =
      typeof dev.circuitNumber === 'number' && Number.isFinite(dev.circuitNumber)
        ? Math.floor(dev.circuitNumber)
        : 0
    if (ckt > 0 || explicitPanelId !== null) {
      const bKey = ckt > 0 ? `${panelId}:${ckt}` : `${panelId}:auto:${dev.id}`
      const hostPanel = explicitPanelId !== null ? panelById.get(explicitPanelId) : undefined
      const hostThreePhase = hostPanel ? isThreePhaseSystem(resolveVoltageSystem(hostPanel.voltageSystem)) : true
      const devPoles = effectivePoles(dev.poles, hostThreePhase)
      const devAmps = typeof dev.breakerAmps === 'number' && dev.breakerAmps > 0 ? dev.breakerAmps : 20
      const devAfci = dev.afciProtected === true || dev.deviceKind === 'afci'
      const devGfci =
        dev.gfciProtected === true ||
        dev.deviceKind === 'gfci' ||
        dev.deviceKind === 'weatherproof-gfci'
      const cur = circuitBreakerMap.get(bKey)
      if (!cur) {
        circuitBreakerMap.set(bKey, {
          poles: devPoles,
          amps: devAmps,
          afci: devAfci,
          gfci: devGfci,
          nodeIds: typeof dev.id === 'string' && dev.id.length > 0 ? [dev.id] : [],
        })
      } else {
        const nextPoles = Math.max(cur.poles, devPoles)
        cur.poles = nextPoles === 3 ? 3 : nextPoles === 2 ? 2 : 1
        cur.amps = Math.max(cur.amps, devAmps)
        cur.afci = cur.afci || devAfci
        cur.gfci = cur.gfci || devGfci
        if (typeof dev.id === 'string' && dev.id.length > 0 && !cur.nodeIds.includes(dev.id)) {
          cur.nodeIds.push(dev.id)
        }
      }
    }
  }
  for (const b of circuitBreakerMap.values()) {
    const prot = [b.afci ? 'AFCI' : '', b.gfci ? 'GFCI' : ''].filter(Boolean).join('/')
    const spec = `${b.poles}P-${b.amps}A${prot ? ` ${prot}` : ''}`
    breakersBySpec[spec] = (breakersBySpec[spec] ?? 0) + 1
    for (const id of b.nodeIds) {
      pushNodeId(breakerNodeIdsBySpec, spec, id)
    }
  }

  const wireByGauge: ElectricalTakeoff['wireByGauge'] = {}
  let totalWireFt = 0
  let totalCableFt = 0
  for (const [key, rawFt] of Object.entries(wireFeetByGauge)) {
    const withWaste = Math.ceil(rawFt * 1.1)
    const gaugeMatch = key.match(/#([0-9/]+)|\b(\d+kcmil)\b/)
    const parsedGauge = (gaugeMatch?.[1] ?? gaugeMatch?.[2]) as WireGauge | undefined
    const rollSizeFt = (parsedGauge && WIRE_ROLL_SIZES[parsedGauge]) || 250
    wireByGauge[key] = {
      feet: withWaste,
      rolls: Math.ceil(withWaste / rollSizeFt),
      rollSizeFt,
    }
    totalWireFt += withWaste
    if (key.startsWith('NM-B ') || key.startsWith('MC ')) {
      totalCableFt += withWaste
    }
  }

  const conduitByTypeAndSize: ElectricalTakeoff['conduitByTypeAndSize'] = {}
  for (const [key, rawFt] of Object.entries(conduitFeet)) {
    const withWaste = Math.ceil(rawFt * 1.1)
    conduitByTypeAndSize[key] = {
      feet: withWaste,
      sticks10Ft: Math.ceil(withWaste / 10),
    }
  }

  const stapleBoxes = totalCableFt > 0 ? Math.ceil(totalCableFt / 4.5 / 200) : 0
  const wireNutBags = devices.length > 0 ? Math.ceil((devices.length * 3) / 100) : 0

  // ─── Line-Item BOM Pricing & Estimated Labor Rollup ──────────────────────
  const laborRate = pricingOptions.laborRatePerHourUsd ?? DEFAULT_LABOR_RATE_USD
  const markupPct = pricingOptions.materialMarkupPct ?? 0
  const markupMult = 1 + markupPct / 100
  const overrides = pricingOptions.priceOverrides ?? {}
  const lineItems: ElectricalBomLineItem[] = []

  const addLine = (
    category: ElectricalBomCategory,
    sku: string,
    description: string,
    quantity: number,
    unit: ElectricalBomLineItem['unit'],
    defaultUnitUsd: number,
    laborHoursPerUnit: number,
    cadSlug?: string,
    rawNodeIds?: readonly string[],
  ) => {
    if (quantity <= 0) return
    const rawUnit = overrides[sku] ?? defaultUnitUsd
    const unitPriceUsd = round2(rawUnit * markupMult)
    const extendedMaterialUsd = round2(unitPriceUsd * quantity)
    const extendedLaborHours = round2(laborHoursPerUnit * quantity)
    const extendedLaborUsd = round2(extendedLaborHours * laborRate)
    const dedupedNodeIds =
      rawNodeIds && rawNodeIds.length > 0
        ? Array.from(new Set(rawNodeIds.filter((id) => typeof id === 'string' && id.length > 0)))
        : undefined
    lineItems.push({
      category,
      sku,
      description,
      cadSlug,
      quantity,
      unit,
      unitPriceUsd,
      extendedMaterialUsd,
      laborHoursPerUnit,
      extendedLaborHours,
      extendedLaborUsd,
      ...(dedupedNodeIds && dedupedNodeIds.length > 0 ? { nodeIds: dedupedNodeIds } : {}),
    })
  }

  for (const p of panels) {
    const occ = p.occupancy === 'commercial' ? 'commercial' : 'residential'
    const vs = resolveVoltageSystem(p.voltageSystem)
    const bus = typeof p.busRatingAmps === 'number' ? p.busRatingAmps : 200
    const nema = typeof p.nemaRating === 'string' ? p.nemaRating : 'NEMA-1'
    const est = estimatePanelPriceUsd(occ, vs, bus, nema)
    addLine(
      'panels-gear',
      `PANEL-${vs}-${bus}A-${nema}`,
      `${(typeof p.name === 'string' && p.name) || p.id}: ${bus}A ${vs} ${nema} Panelboard`,
      1,
      'ea',
      est.usd,
      est.hrs,
      est.cadSlug,
      typeof p.id === 'string' && p.id.length > 0 ? [p.id] : undefined,
    )
  }

  for (const tx of transformers) {
    const kva = typeof tx.kvaRating === 'number' ? tx.kvaRating : 75
    const est = estimateTransformerPriceUsd(kva)
    addLine(
      'panels-gear',
      `TX-${kva}KVA`,
      `${(typeof tx.name === 'string' && tx.name) || tx.id}: ${kva} kVA Dry-Type Step-Down Transformer`,
      1,
      'ea',
      est.usd,
      est.hrs,
      'transformer-75kva-480v',
      typeof tx.id === 'string' && tx.id.length > 0 ? [tx.id] : undefined,
    )
  }

  for (const [spec, count] of Object.entries(breakersBySpec)) {
    const est = estimateBreakerPriceUsd(spec)
    addLine(
      'breakers',
      `BKR-${spec.replace(/\s+/g, '-')}`,
      `Circuit Breaker (${spec})`,
      count,
      'ea',
      est.usd,
      est.hrs,
      'breaker-1p-2p-3p-set',
      breakerNodeIdsBySpec[spec],
    )
  }

  for (const [bType, count] of Object.entries(boxesByType)) {
    const spec = BOX_UNIT_PRICES_USD[bType] ?? BOX_UNIT_PRICES_USD['single-gang-standard']!
    addLine(
      'outlet-boxes',
      `BOX-${bType}`,
      spec.label,
      count,
      'ea',
      spec.usd,
      spec.hrs,
      spec.cadSlug,
      boxNodeIdsByType[bType],
    )
  }

  for (const [dKey, info] of Object.entries(devicesByKind)) {
    const dKind = dKey.split(':')[0] ?? 'duplex'
    const spec = DEVICE_UNIT_PRICES_USD[dKind] ?? DEVICE_UNIT_PRICES_USD.duplex!
    const isCommLuminaire = dKind === 'luminaire' && info.occupancy === 'commercial'
    const unitUsd = isCommLuminaire ? 98.0 : dKind === 'luminaire' ? 42.0 : spec.usd
    const label = isCommLuminaire
      ? 'Commercial 2x4 LED Recessed Troffer Fixture'
      : dKind === 'luminaire'
        ? 'Residential Flush LED Ceiling Luminaire'
        : spec.label
    const cadSlug =
      dKind === 'luminaire'
        ? isCommLuminaire
          ? 'fixture-troffer-2x4'
          : 'fixture-flush-ceiling-drum'
        : spec.cadSlug
    addLine(
      spec.category,
      `DEV-${dKind}-${info.occupancy}`,
      label,
      info.count,
      'ea',
      unitUsd,
      spec.hrs,
      cadSlug,
      deviceNodeIdsByKind[dKey],
    )
  }

  for (const [cKey, info] of Object.entries(conduitByTypeAndSize)) {
    const [sizeRaw, typeRaw] = cKey.split(' ')
    const size = (sizeRaw ?? '3/4"') as ConduitTradeSize
    const cType = (typeRaw === 'PVC-40' || typeRaw === 'RMC' ? typeRaw : 'EMT') as
      | 'EMT'
      | 'PVC-40'
      | 'RMC'
    const stickUsd = CONDUIT_STICK_PRICES_USD[cType]?.[size] ?? 11.4
    const hrsPerStick = cType === 'RMC' ? 0.65 : cType === 'PVC-40' ? 0.32 : 0.42
    addLine(
      'conduit-fittings',
      `COND-${cType}-${size}`,
      `${size} ${cType} Conduit (10 ft stick, incl. 10% waste)`,
      info.sticks10Ft,
      'stick (10ft)',
      stickUsd,
      hrsPerStick,
      'fitting-emt-connector-coupling',
      conduitNodeIdsByKey[cKey],
    )

    // Matching connectors (2/run), couplings (1/stick), and 1-hole straps (1 per 8 ft)
    const runCount = conduitRunCountByKey[cKey] ?? 1
    const fittingQty = runCount * 2 + info.sticks10Ft + Math.ceil(info.feet / 8)
    addLine(
      'conduit-fittings',
      `FIT-${cType}-${size}`,
      `${size} ${cType} Connectors, Couplings & Support Straps`,
      fittingQty,
      'ea',
      cType === 'RMC' ? 3.85 : 1.45,
      0.06,
      'fitting-emt-connector-coupling',
      conduitNodeIdsByKey[cKey],
    )
  }

  for (const [wKey, info] of Object.entries(wireByGauge)) {
    const est = estimateWireUnitPricePerFtUsd(wKey)
    const matLabel = wKey.includes(' AL ') ? 'Aluminum' : 'Copper'
    addLine(
      'wire-cable',
      `WIRE-${wKey.replace(/\s+/g, '-')}`,
      `${wKey} ${matLabel} Conductor / Cable (incl. 10% waste)`,
      info.feet,
      'ft',
      est.usd,
      est.hrsPerFt,
      undefined,
      wireNodeIdsByKey[wKey],
    )
  }

  if (stapleBoxes > 0) {
    addLine('consumables', 'CONS-STAPLES', 'NM-B Staples / Conduit Fastener Box (200 ct)', stapleBoxes, 'box', 14.5, 0)
  }
  if (wireNutBags > 0) {
    addLine('consumables', 'CONS-WIRENUTS', 'UL Listed Wire Connectors / Wago Pack (100 ct)', wireNutBags, 'bag', 18.5, 0)
  }

  const materialSubtotalUsd = round2(lineItems.reduce((s, i) => s + i.extendedMaterialUsd, 0))
  const laborHoursTotal = round2(lineItems.reduce((s, i) => s + i.extendedLaborHours, 0))
  const laborSubtotalUsd = round2(lineItems.reduce((s, i) => s + i.extendedLaborUsd, 0))
  const estimatedTotalUsd = round2(materialSubtotalUsd + laborSubtotalUsd)

  const pricing: ElectricalPricingSummary = {
    currency: 'USD',
    laborRatePerHourUsd: laborRate,
    materialMarkupPct: markupPct,
    materialSubtotalUsd,
    laborHoursTotal,
    laborSubtotalUsd,
    estimatedTotalUsd,
    lineItems,
    disclaimer:
      'Reference 2026 US electrical supply-house estimates only; override unit prices with live distributor quotes before bidding.',
  }

  return {
    wireByGauge,
    conduitByTypeAndSize,
    boxesByType,
    breakersBySpec,
    panelCount: panels.length,
    transformerCount: transformers.length,
    deviceCount: devices.length,
    totalWireFt,
    stapleBoxes,
    wireNutBags,
    pricing,
  }
}

export interface PascalBomBuildOptions {
  readonly injectedParts?: readonly CallerInjectedPart[]
}

export function buildElectricalPascalBom(
  nodes: Readonly<Record<string, SceneNodeLike>>,
  pricingOptions: ElectricalPricingOptions = {},
  bomOptions: PascalBomBuildOptions = {},
): PascalBomFragment {
  // Always emit pre-markup material costs into PascalBomFragment so mergePascalBoms() applies markup once.
  const fragment = toElectricalPascalBom(buildElectricalTakeoff(nodes, { ...pricingOptions, materialMarkupPct: 0 }).pricing)
  return Array.isArray(bomOptions.injectedParts) && bomOptions.injectedParts.length > 0
    ? applyCallerInjectedPartsToFragment(fragment, bomOptions.injectedParts)
    : fragment
}
