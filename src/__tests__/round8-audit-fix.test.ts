import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { electricalAgentOperations } from '../agent-operations'
import { electricalAgentTools } from '../agent-tools'
import { buildElectricalBoxCad } from '../cad/boxes'
import { buildConduitRunCad, buildDeviceCad } from '../cad/equipment'
import { circuitRunColor } from '../cad/materials'
import { buildWiredPanelInteriorCad } from '../cad/panel-interior'
import { auditSceneElectrical } from '../nec/audit'
import { findNextWallPlacement, planDeviceAutoConnection, planNecAutoPopulate } from '../nec/autopopulate'
import { extractBonesFramingContext } from '../nec/framing-interop'
import {
  calculateCommercialLoad,
  calculateResidentialLoad,
  calculateSceneLoad,
  estimateSceneFloorAreaSqFt,
  type SceneNodeLike,
} from '../nec/load-calc'
import {
  buildElectricalTakeoff,
  buildPanelSchedule,
  findNextFreePanelCircuit,
} from '../nec/panel-schedule'
import {
  estimateTransformerPriceUsd,
  estimateWireUnitPricePerFtUsd,
  formatElectricalBomCsv,
} from '../nec/pricing'
import {
  extractRoutingCavities,
  extractTradeObstacles,
  routeElectricalRun,
} from '../nec/routing'
import {
  calculateBoxFill,
  calculateConduitFill,
  calculateDeratedAmpacity,
  calculateTransformerSizing,
  calculateVoltageDrop,
  recommendWireGauge,
} from '../nec/sizing'
import { formatWireGauge } from '../nec/tables'

const rootDir = fileURLToPath(new URL('../..', import.meta.url))

describe('Round 8 Full-Plugin Audit-Fix Regression Suite (B-01..B-23, O-01..O-08, C-01..C-05)', () => {
  test('B-01: ./nec entry boundary gate regex catches @pascal-app/core and @pascal-app/editor', () => {
    const src = fs.readFileSync(path.join(rootDir, 'scripts/check-render-entry.ts'), 'utf8')
    const match = src.match(/const necHits = await checkForbidden\(\s*necEntry,\s*(\/[^,\n]+\/),/)
    expect(match).not.toBeNull()
    const re = new RegExp(match![1]!.slice(1, -1))
    expect(re.test('@pascal-app/core')).toBe(true)
    expect(re.test('@pascal-app/editor')).toBe(true)
    expect(re.test('@pascal-app/viewer')).toBe(true)
    expect(re.test('three')).toBe(true)
    expect(re.test('react')).toBe(true)
    expect(re.test('@kruschdev/pascal-mep-kernel')).toBe(false)
  })

  test('B-02 & C-01: Zod schemas preserve dynamic runtime defaults and align preferredChaseY / metadata', () => {
    const toolByName = (name: string) => electricalAgentTools.tools.find((t) => t.name === name)!

    // Panel: commercial + 100A bus should not get forced to 120/240V-1P / 200A main / 40 spaces
    const panelSchema = z.object(toolByName('electrical_place_panel').input as Record<string, z.ZodTypeAny>)
    const parsedPanel = panelSchema.parse({ position: [0, 1.5, 0], occupancy: 'commercial', busRatingAmps: 100 })
    expect(parsedPanel.voltageSystem).toBeUndefined()
    expect(parsedPanel.mainBreakerAmps).toBeUndefined()
    expect(parsedPanel.spaces).toBeUndefined()

    const panelOut = electricalAgentOperations.electrical_place_panel(
      { lvl_1: { id: 'lvl_1', type: 'level', height: 2.4 } as never },
      parsedPanel as never,
      { activeLevelId: 'lvl_1' },
    )
    const pNode = panelOut.changes!.create![0]!.node as unknown as Record<string, unknown>
    expect(pNode.voltageSystem).toBe('120/208V-3P')
    expect(pNode.mainBreakerAmps).toBe(100)
    expect(pNode.spaces).toBe(42)
    expect(pNode.coverRemoved).toBe(false)

    // Transformer & device unnamed defaults
    const txSchema = z.object(toolByName('electrical_place_transformer').input as Record<string, z.ZodTypeAny>)
    const parsedTx = txSchema.parse({ position: [1, 0, 1], kvaRating: 150 })
    expect(parsedTx.name).toBeUndefined()
    const txOut = electricalAgentOperations.electrical_place_transformer(
      { lvl_1: { id: 'lvl_1', type: 'level', height: 3.0 } as never },
      parsedTx as never,
      { activeLevelId: 'lvl_1' },
    )
    expect(txOut.result.name).toBe('TX-1 (150 kVA)')

    const devSchema = z.object(toolByName('electrical_place_device').input as Record<string, z.ZodTypeAny>)
    const parsedDev = devSchema.parse({ position: [1, 1.2, 0], deviceKind: 'evse' })
    expect(parsedDev.name).toBeUndefined()

    // preferredChaseY optional & min 0.2 on both route_circuit and autopopulate_nec
    const routeSchema = z.object(toolByName('electrical_route_circuit').input as Record<string, z.ZodTypeAny>)
    const autoSchema = z.object(toolByName('electrical_autopopulate_nec').input as Record<string, z.ZodTypeAny>)
    expect(routeSchema.parse({ panelId: 'p1', targetDeviceId: 'd1' }).preferredChaseY).toBeUndefined()
    expect(autoSchema.parse({}).preferredChaseY).toBeUndefined()
    expect(autoSchema.parse({ preferredChaseY: 0.25 }).preferredChaseY).toBe(0.25)
  })

  test('B-03, B-04, B-05, & O-03: Agent operations honor explicit overrides, refuse invalid IDs, scope panel takeoff, and protect transformer-fed panels', () => {
    const baseScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.4 },
      lvl_2: { id: 'lvl_2', type: 'level', height: 2.4 },
      wall_1: { id: 'wall_1', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [6, 0], thickness: 0.14, height: 2.4 },
      p1: { id: 'p1', type: 'electrical:panel', parentId: 'lvl_1', name: 'MDP-1', position: [0.5, 1.5, 0.08], rotation: 0, occupancy: 'residential', voltageSystem: '120/240V-1P', busRatingAmps: 200, mainBreakerAmps: 200, spaces: 40 },
      p2: { id: 'p2', type: 'electrical:panel', parentId: 'lvl_2', name: 'SP-2', position: [0.5, 1.5, 0.08], rotation: 0, occupancy: 'residential', voltageSystem: '120/240V-1P', busRatingAmps: 100, mainBreakerAmps: 100, spaces: 20 },
      d1: { id: 'd1', type: 'electrical:device', parentId: 'lvl_1', panelId: 'p1', circuitNumber: 1, deviceKind: 'duplex', breakerAmps: 15, wireGauge: '14', position: [2, 0.38, 0.08] },
      d2: { id: 'd2', type: 'electrical:device', parentId: 'lvl_2', panelId: 'p2', circuitNumber: 1, deviceKind: 'duplex', breakerAmps: 20, wireGauge: '12', position: [2, 0.38, 0.08] },
      tx_other: { id: 'tx_other', type: 'electrical:transformer', parentId: 'lvl_2', fedFromPanelId: 'p1', name: 'TX-2', position: [3, 0, 1], kvaRating: 45 },
    }

    // B-03: explicit overrides win over autoConn
    const placed = electricalAgentOperations.electrical_place_device(
      baseScene as never,
      {
        levelId: 'lvl_1',
        position: [3, 0.38, 0.08],
        deviceKind: 'duplex',
        panelId: 'p1',
        circuitNumber: 1,
        breakerAmps: 20,
        wireGauge: '10',
        gfciProtected: true,
        afciProtected: true,
        autoWire: true,
      },
      { activeLevelId: 'lvl_1' },
    )
    const devNode = placed.changes!.create![0]!.node as unknown as Record<string, unknown>
    expect(devNode.breakerAmps).toBe(20)
    expect(devNode.wireGauge).toBe('10')
    expect(devNode.gfciProtected).toBe(true)
    expect(devNode.afciProtected).toBe(true)

    // B-04: refuse invalid explicit levelId and non-panel panelId/fedFromPanelId
    expect(() =>
      electricalAgentOperations.electrical_autopopulate_nec(
        baseScene as never,
        { levelId: 'lvl_nonexistent', clearExisting: true },
        { activeLevelId: 'lvl_1' },
      ),
    ).toThrow()
    expect(() =>
      electricalAgentOperations.electrical_place_device(
        baseScene as never,
        { levelId: 'lvl_1', position: [1, 0.4, 0], panelId: 'wall_1' },
        { activeLevelId: 'lvl_1' },
      ),
    ).toThrow()
    expect(() =>
      electricalAgentOperations.electrical_place_transformer(
        baseScene as never,
        { levelId: 'lvl_1', position: [1, 0, 1], fedFromPanelId: 'd1' },
        { activeLevelId: 'lvl_1' },
      ),
    ).toThrow()

    // B-05: electrical_generate_schedule scopes takeoff to input.panelId
    const p1Sched = electricalAgentOperations.electrical_generate_schedule(baseScene as never, { panelId: 'p1' })
    const allSched = electricalAgentOperations.electrical_generate_schedule(baseScene as never, {})
    expect((p1Sched.result.takeoff as { panelCount: number }).panelCount).toBe(1)
    expect((p1Sched.result.takeoff as { deviceCount: number }).deviceCount).toBe(1)
    expect((allSched.result.takeoff as { panelCount: number }).panelCount).toBe(2)
    expect((allSched.result.takeoff as { deviceCount: number }).deviceCount).toBe(2)

    // O-03: clearExisting on lvl_1 preserves p1 because lvl_2's tx_other references fedFromPanelId='p1'
    const cleared = electricalAgentOperations.electrical_autopopulate_nec(
      baseScene as never,
      { levelId: 'lvl_1', clearExisting: true, includeWiring: false },
      { activeLevelId: 'lvl_1' },
    )
    expect(cleared.changes?.delete ?? []).not.toContain('p1')

    // O-03 & C-01: 0 VA switch route persists loadAmps: 0 and includes runKind/fromNodeId/avoidedObstaclesCount
    const swScene: Record<string, SceneNodeLike> = {
      ...baseScene,
      sw1: { id: 'sw1', type: 'electrical:device', parentId: 'lvl_1', panelId: 'p1', circuitNumber: 3, deviceKind: 'switch-1p', loadVa: 0, breakerAmps: 15, position: [2, 1.22, 0.08] },
    }
    const routed = electricalAgentOperations.electrical_route_circuit(
      swScene as never,
      { panelId: 'p1', targetDeviceId: 'sw1' },
      { activeLevelId: 'lvl_1' },
    )
    const rNode = routed.changes!.create![0]!.node as unknown as Record<string, unknown>
    const rMeta = rNode.metadata as Record<string, unknown>
    expect(rNode.loadAmps).toBe(0)
    expect(['home-run', 'homerun']).toContain(String(rMeta.runKind))
    expect(rMeta.fromNodeId).toBe('p1')
    expect(typeof rMeta.avoidedObstaclesCount).toBe('number')
    expect((rMeta.preferredChaseY as number)).toBeLessThan(2.4)
  })

  test('B-06, B-07, & C-02: Sizing calculators handle #18/#16 box fill, 0-conductor fill, 0A/65C wire gauge, and NEC 240.21(C) transformer secondary', () => {
    // #18-only box uses 1.5 cu in allowance (not 2.0 cu in #14)
    const box18 = calculateBoxFill({
      boxType: 'single-gang-standard',
      conductors: [{ gauge: '18', count: 4 }],
      deviceYokeCount: 1,
      internalClampCount: 1,
      equipmentGroundCount: 1,
    })
    expect(box18.totalRequiredCuIn).toBe(12)

    // 0-conductor conduit fill reports maxAllowedFillPct = 0
    const emptyFill = calculateConduitFill({ conduitType: 'emt', tradeSize: '1/2"', conductors: [] })
    expect(emptyFill.maxAllowedFillPct).toBe(0)
    expect(emptyFill.compliant).toBe(true)

    // 65°C with 60°C insulation has 0A allowable — recommendWireGauge must skip allowable <= 0
    const hotGauge = recommendWireGauge({ insulationRating: '60C', ambientTempC: 65, loadAmps: 0 })
    expect(hotGauge).toBe('750kcmil')

    // NEC 240.21(C): 75 kVA 480->208V (300A secondary OCPD) recommends >= 300A Cu secondary (350kcmil = 310A)
    const tx = calculateTransformerSizing(75, 480, 208)
    expect(tx.maxSecondaryOcpdAmps).toBe(300)
    expect(tx.recommendedSecondaryCuGauge).toBe('350kcmil')

    // Negative/NaN voltage drop clamped cleanly; voltage <= 0 is non-compliant and keeps gauge
    const vdNeg = calculateVoltageDrop({ wireGauge: '12', loadAmps: -10, oneWayLengthFt: -50, voltage: 120, phases: 1 })
    expect(vdNeg.voltageDropVolts).toBe(0)
    expect(vdNeg.voltageDropPct).toBe(0)
    const vdZeroV = calculateVoltageDrop({ wireGauge: '10', loadAmps: 20, oneWayLengthFt: 50, voltage: 0, phases: 1 })
    expect(vdZeroV.compliant).toBe(false)
    expect(vdZeroV.recommendedGauge).toBe('10')

    // NEC Table 220.55 Col. C monotonicity across 40 -> 41 ranges (55 kW -> 55.75 kW)
    const ranges40 = calculateResidentialLoad({
      squareFootage: 2000,
      appliances: Array.from({ length: 40 }, (_, i) => ({ name: `Range ${i + 1}`, watts: 12000 })),
    })
    const ranges41 = calculateResidentialLoad({
      squareFootage: 2000,
      appliances: Array.from({ length: 41 }, (_, i) => ({ name: `Range ${i + 1}`, watts: 12000 })),
    })
    expect(ranges40.applianceTotalVa).toBe(55000)
    expect(ranges41.applianceTotalVa).toBe(55750)

    // NEC 240.4(D) note logs clamped safeGauge
    const amp18 = calculateDeratedAmpacity({ wireGauge: '18' as never, loadAmps: 10 })
    expect(amp18.notes.some((n) => n.includes('14 AWG'))).toBe(true)
  })

  test('B-08, O-01, O-02, & O-08: Load calc deduplication, outdoor lanai exclusion, NEC 220.57 EVSE min, multi-range/dryer, HP+strip, and pricing/CSV safety', () => {
    // Commercial motor-load with mepSourceNodeId and isMotor=false is NOT double-counted
    const commScene: Record<string, SceneNodeLike> = {
      z1: { id: 'z1', type: 'zone', name: 'Office', category: 'office', polygon: [[0, 0], [10, 0], [10, 10], [0, 10]] },
      z_lanai: { id: 'z_lanai', type: 'zone', name: 'Lanai', category: 'lanai', polygon: [[10, 0], [20, 0], [20, 10], [10, 10]] },
      p1: { id: 'p1', type: 'electrical:panel', occupancy: 'commercial', voltageSystem: '120/208V-3P' },
      m1: {
        id: 'm1',
        type: 'electrical:device',
        deviceKind: 'motor-load',
        isMotor: false,
        loadVa: 5000,
        metadata: { mepSourceNodeId: 'pump_1' },
      },
    }
    expect(estimateSceneFloorAreaSqFt(commScene)).toBeCloseTo(1076.39, 1)
    const commLoad = calculateSceneLoad(commScene)
    expect(commLoad.occupancy).toBe('commercial')
    if (commLoad.occupancy === 'commercial') {
      expect(commLoad.motorTotalVa).toBe(5000)
      expect(commLoad.dedicatedTotalVa).toBe(0)
    }

    // Invalid buildingType throws clear Error; NaN inputs don't poison load
    expect(() =>
      calculateCommercialLoad({ squareFootage: 1000, buildingType: 'spaceship' as never }),
    ).toThrow()
    const nanSafe = calculateResidentialLoad({
      squareFootage: 1500,
      appliances: [{ name: 'EVSE', watts: 1920 }], // NEC 220.57 min 7,200 VA
    })
    expect(nanSafe.evseLoadVa).toBe(7200)

    // Multi-range Table 220.55 Col. C (2x 12kW = 11,000 VA) & 5 dryers (85%)
    const multiApp = calculateResidentialLoad({
      squareFootage: 2000,
      appliances: [
        { name: 'Range 1', watts: 12000 },
        { name: 'Range 2', watts: 12000 },
        { name: 'Dryer 1', watts: 5000 },
        { name: 'Dryer 2', watts: 5000 },
        { name: 'Dryer 3', watts: 5000 },
        { name: 'Dryer 4', watts: 5000 },
        { name: 'Dryer 5', watts: 5000 },
      ],
    })
    expect(multiApp.applianceTotalVa).toBe(11000 + Math.round(25000 * 0.85))

    // Optional Method NEC 220.82(C)(3): HP (100%) + supplemental strip heat (65%) combine
    const optHp = calculateResidentialLoad({
      squareFootage: 2000,
      method: 'optional',
      appliances: [
        { name: '3-Ton Heat Pump', watts: 4000 },
        { name: 'Central Electric Furnace Strip', watts: 10000 },
      ],
    })
    // 100% HP (4000) + 65% central strip (6500) = 10500 VA
    expect(optHp.totalDemandVa).toBe(optHp.demandedGeneralVa + 10500)

    // Pricing & CSV sanitization
    expect(Number.isFinite(estimateTransformerPriceUsd(Number.NaN).usd)).toBe(true)
    expect(estimateWireUnitPricePerFtUsd('250kcmil THHN').usd).toBe(10.6)
    expect(estimateWireUnitPricePerFtUsd('SER-2/0-ALUMINUM').usd).toBeLessThan(estimateWireUnitPricePerFtUsd('#2/0 CU').usd)
    const csv = formatElectricalBomCsv({
      currency: 'USD',
      laborRatePerHourUsd: 115,
      materialMarkupPct: 0,
      materialSubtotalUsd: 10,
      laborHoursTotal: 1,
      laborSubtotalUsd: 115,
      estimatedTotalUsd: 125,
      disclaimer: '',
      lineItems: [
        {
          category: 'panels-gear',
          sku: 'TEST',
          description: 'Safe',
          cadSlug: '=HYPERLINK("evil")',
          quantity: 1,
          unit: 'ea',
          unitPriceUsd: 10,
          extendedMaterialUsd: 10,
          laborHoursPerUnit: 1,
          extendedLaborHours: 1,
          extendedLaborUsd: 115,
        },
      ],
    })
    expect(csv).toContain("'=HYPERLINK")
  })

  test('B-09, B-10, B-11, O-04, & C-04: Panel schedule 1P clamp, >30A gauge, atomic conflict/overflow, takeoff unassigned/staples, and audit NEC 408.36 + shared OCPD', () => {
    const panel: SceneNodeLike = {
      id: 'p1',
      type: 'electrical:panel',
      name: 'MDP-1',
      occupancy: 'residential',
      voltageSystem: '120/240V-1P',
      busRatingAmps: 100,
      mainBreakerAmps: 200, // Illegal per NEC 408.36!
      mainType: 'main-breaker',
      spaces: 4,
      position: [0, 1.5, 0],
    }
    const devs: SceneNodeLike[] = [
      { id: 'd1', type: 'electrical:device', panelId: 'p1', circuitNumber: 1, poles: 3, breakerAmps: 50, loadVa: 9600, deviceKind: 'evse', position: [2, 1.2, 0] },
      { id: 'd_over', type: 'electrical:device', panelId: 'p1', circuitNumber: 3, poles: 2, breakerAmps: 40, loadVa: 7200, deviceKind: 'dedicated-240v', position: [3, 1.2, 0] },
    ]
    const sched = buildPanelSchedule(panel, devs)
    // 3P clamped to 2P on 1-phase panel; 50A fallback gauge is #6 (not #10); overflowing ckt 3 not energized
    expect(sched.rows[0]!.left!.poles).toBe(2)
    expect(sched.rows[0]!.left!.wireGauge).toBe('6')
    expect(sched.overflowCircuits.length).toBe(1)
    expect(sched.totalConnectedVa).toBe(9600)
    // When all 4 spaces (1,3 and 2,4) are occupied, findNextFreePanelCircuit returns maxSpaces + 1 (5)
    const fullDevs: SceneNodeLike[] = [
      ...devs,
      { id: 'd2', type: 'electrical:device', panelId: 'p1', circuitNumber: 2, poles: 2, breakerAmps: 30, loadVa: 5000, deviceKind: 'dedicated-240v', position: [4, 1.2, 0] },
    ]
    expect(findNextFreePanelCircuit(panel, fullDevs, 2)).toBe(5)

    // Takeoff includes unassigned panel-attached devices and computes staples from cable footage only
    const emtOnlyScene: Record<string, SceneNodeLike> = {
      p1: { ...panel, mainBreakerAmps: 100, spaces: 20 },
      d_unassigned: { id: 'd_u', type: 'electrical:device', panelId: 'p1', circuitNumber: 0, deviceKind: 'duplex', breakerAmps: 20, position: [2, 0.38, 0] },
      r_emt: { id: 'r1', type: 'electrical:conduit-run', panelId: 'p1', racewayType: 'emt', tradeSize: '3/4"', wireGauge: '12', totalConductorCount: 3, path: [[0, 1.5, 0], [10, 1.5, 0]] },
    }
    const takeoff = buildElectricalTakeoff(emtOnlyScene)
    expect(Object.keys(takeoff.breakersBySpec).length).toBeGreaterThan(0)
    expect(takeoff.stapleBoxes).toBe(0)

    // Audit flags NEC 408.36 mainBreakerAmps > busRatingAmps AND catches #14 homerun on shared 30A circuit
    const auditScene: Record<string, SceneNodeLike> = {
      p1: panel,
      d_a: { id: 'd_a', type: 'electrical:device', panelId: 'p1', circuitNumber: 2, deviceKind: 'duplex', breakerAmps: 15, wireGauge: '14', position: [2, 0.38, 0] },
      d_b: { id: 'd_b', type: 'electrical:device', panelId: 'p1', circuitNumber: 2, deviceKind: 'duplex', breakerAmps: 30, wireGauge: '10', position: [3, 0.38, 0] },
      r_hr: { id: 'r_hr', type: 'electrical:conduit-run', panelId: 'p1', targetDeviceId: 'd_a', circuitNumber: 2, racewayType: 'nm-b', wireGauge: '14', loadAmps: 10, path: [[0, 1.5, 0], [2, 0.38, 0]] },
    }
    const report = auditSceneElectrical(auditScene)
    expect(report.findings.some((f) => f.codeRef === 'NEC 408.36' && f.title.includes('Main breaker'))).toBe(true)
    expect(report.findings.some((f) => f.codeRef === 'NEC 240.4(D)' && f.nodeIds.includes('r_hr'))).toBe(true)
  })

  test('B-12, B-13, B-14, B-15, B-16, O-06, & C-03: Autopopulate group-nested walls, multi-zone wall, hallway 3-way, multi-building panel isolation, includeWiring=false NM-B sizing, and framing NaN guard', () => {
    // O-01 framing-interop NaN guard
    const framing = extractBonesFramingContext({
      lvl_1: { id: 'lvl_1', type: 'level' },
      svc: { id: 'svc', type: 'bones:service', parentId: 'lvl_1', serviceType: 'panel', position: [Number.NaN, 1, 0] },
    })
    expect(framing.servicePanel?.position).toBeUndefined()

    // B-12, B-13, B-14, B-15: Multi-building + group-nested walls + open-plan wall + hallway 3-way
    const scene: Record<string, SceneNodeLike> = {
      bldg_a: { id: 'bldg_a', type: 'building', name: 'Main House' },
      bldg_b: { id: 'bldg_b', type: 'building', name: 'ADU' },
      lvl_a: { id: 'lvl_a', type: 'level', parentId: 'bldg_a', height: 2.74 },
      lvl_b: { id: 'lvl_b', type: 'level', parentId: 'bldg_b', height: 2.74 },
      grp_b: { id: 'grp_b', type: 'group', parentId: 'lvl_b' },
      // Existing panel in Building A — must NOT be reused by Building B
      p_a: { id: 'p_a', type: 'electrical:panel', parentId: 'lvl_a', name: 'MDP-1', position: [0.5, 1.52, 0.08], rotation: 0, occupancy: 'residential', voltageSystem: '120/240V-1P', busRatingAmps: 200, mainBreakerAmps: 200, spaces: 40 },
      // Group-nested 10m x 4m room in Building B split into open-plan Living (0..6) + Kitchen (6..10)
      w_n: { id: 'w_n', type: 'wall', parentId: 'grp_b', start: [20, 0], end: [30, 0], thickness: 0.14, height: 2.74 },
      w_e: { id: 'w_e', type: 'wall', parentId: 'grp_b', start: [30, 0], end: [30, 4], thickness: 0.14, height: 2.74 },
      w_s: { id: 'w_s', type: 'wall', parentId: 'grp_b', start: [30, 4], end: [20, 4], thickness: 0.14, height: 2.74 },
      w_w: { id: 'w_w', type: 'wall', parentId: 'grp_b', start: [20, 4], end: [20, 0], thickness: 0.14, height: 2.74 },
      z_liv: { id: 'z_liv', type: 'zone', parentId: 'grp_b', name: 'Living Room', category: 'living', polygon: [[20, 0], [26, 0], [26, 4], [20, 4]] },
      z_kit: { id: 'z_kit', type: 'zone', parentId: 'grp_b', name: 'Kitchen', category: 'kitchen', polygon: [[26, 0], [30, 0], [30, 4], [26, 4]] },
      // Dedicated 48A EVSE in Building B to verify includeWiring:false still sizes NM-B 60C properly (#4 Cu, not #6)
      ev_sku: { id: 'ev_sku', type: 'catalog:sku-item', parentId: 'lvl_b', name: 'ChargePoint Home Flex 48A EVSE', position: [29.8, 1.2, 2], rotation: -Math.PI / 2 },
    }
    const planB = planNecAutoPopulate(scene, { levelId: 'lvl_b', includeWiring: false })
    expect(planB.createdPanel).not.toBeNull() // B-15: spawned own panel for ADU
    expect(planB.devices.length).toBeGreaterThan(4) // B-13: group-nested walls/zones recognized
    const kitDevs = planB.devices.filter((d) => d.position[0] > 26 && d.circuitGroup.startsWith('Kitchen SAB'))
    expect(kitDevs.length).toBeGreaterThan(0) // B-14: open-plan Kitchen side populated
    const evDev = planB.devices.find((d) => d.deviceKind === 'evse')
    expect(evDev).toBeDefined()
    expect(evDev!.wireGauge).toBe('4') // B-16: 48A*1.25=60A on NM-B 60°C needs #4 Cu (not #6=55A)

    // B-12: ceiling-fan room rank demotes 'closet Walk-in Closet'
    const fanScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.74 },
      z_closet: { id: 'z_closet', type: 'zone', parentId: 'lvl_1', name: 'Walk-in Closet', category: 'closet', polygon: [[0, 0], [5, 0], [5, 5], [0, 5]] },
      z_bed: { id: 'z_bed', type: 'zone', parentId: 'lvl_1', name: 'Guest Bedroom', category: 'bedroom', polygon: [[5, 0], [9, 0], [9, 4], [5, 4]] },
    }
    const fanSpot = findNextWallPlacement(fanScene, 'lvl_1', { deviceKind: 'ceiling-fan' })
    expect(fanSpot.position[0]).toBeGreaterThanOrEqual(5)

    // C-03: GFCI device cannot join smoke-co circuit in planDeviceAutoConnection
    const smokeScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.74 },
      p1: { id: 'p1', type: 'electrical:panel', parentId: 'lvl_1', position: [0.5, 1.5, 0.08], rotation: 0, spaces: 40 },
      smk1: { id: 'smk1', type: 'electrical:device', parentId: 'lvl_1', panelId: 'p1', circuitNumber: 5, deviceKind: 'smoke-co', afciProtected: true, gfciProtected: false, position: [2, 2.7, 2] },
    }
    const conn = planDeviceAutoConnection(
      smokeScene,
      {
        id: 'new_gfci',
        name: 'Bath GFCI',
        position: [3, 1.12, 2],
        rotation: 0,
        deviceKind: 'gfci',
        occupancy: 'residential',
        panelId: 'p1',
        circuitNumber: 5,
        poles: 1,
        breakerAmps: 20,
        loadVa: 180,
        continuous: false,
        gfciProtected: true,
        afciProtected: false,
        boxType: 'single-gang-deep',
        wireGauge: '12',
        conductorCount: 4,
      },
      { levelId: 'lvl_1' },
    )
    expect(conn.circuitNumber).not.toBe(5)
  })

  test('B-15, B-17, B-18, & O-05: Routing scopes crawlspace-zone across buildings/stories, parses 3D beams, and handles explicit wing roofs', () => {
    // B-15: Crawlspace in Building B must not leak into Building A
    const multiBldg: Record<string, SceneNodeLike> = {
      bldg_a: { id: 'bldg_a', type: 'building' },
      bldg_b: { id: 'bldg_b', type: 'building' },
      lvl_a: { id: 'lvl_a', type: 'level', parentId: 'bldg_a', level: 0, height: 2.7 },
      lvl_b_bsmt: { id: 'lvl_b_bsmt', type: 'level', parentId: 'bldg_b', level: -1, height: 2.4 },
      z_bsmt: { id: 'z_bsmt', type: 'zone', parentId: 'lvl_b_bsmt', name: 'Damp Basement', category: 'basement', polygon: [[20, 0], [26, 0], [26, 6], [20, 6]] },
    }
    const cavA = extractRoutingCavities(multiBldg, 'lvl_a')
    expect(cavA.hasCrawlSpace).toBe(false)
    expect(cavA.crawlSpaceWet).toBe(false)

    // B-17: 3D structural:beam [x, y, z] places box at real Z, not Y
    const beamObs = extractTradeObstacles(
      {
        lvl_1: { id: 'lvl_1', type: 'level', height: 3.0 },
        b1: { id: 'b1', type: 'structural:beam', parentId: 'lvl_1', start: [0, 2.2, 5], end: [4, 2.8, 5], widthIn: 3.5, depthIn: 11.875 },
      },
      'lvl_1',
    )
    expect(beamObs.length).toBeGreaterThan(0)
    for (const o of beamObs) {
      expect(o.box.min[2]).toBeGreaterThan(4.5)
      expect(o.box.max[2]).toBeLessThan(5.5)
    }

    // B-18: Stepped 2-story house still extracts explicit wing roof segments on Level 1
    const stepped: Record<string, SceneNodeLike> = {
      bldg_1: { id: 'bldg_1', type: 'building' },
      lvl_1: { id: 'lvl_1', type: 'level', parentId: 'bldg_1', level: 0, height: 2.74 },
      lvl_2: { id: 'lvl_2', type: 'level', parentId: 'bldg_1', level: 1, height: 2.74 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [10, 0], height: 2.74 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl_2', start: [0, 0], end: [5, 0], height: 2.74 },
      wing_roof: { id: 'wing_roof', type: 'roof-segment', parentId: 'lvl_1', position: [7.5, 2.74, 2.5], width: 5, depth: 5, roofType: 'shed', roofHeight: 0.4 },
    }
    const cav1 = extractRoutingCavities(stepped, 'lvl_1')
    expect((cav1.explicitRoofSegs?.length ?? 0)).toBeGreaterThan(0)

    // O-05: Smoke test exterior route still returns valid 3D path
    const extRes = routeElectricalRun([1, 1.5, 0.1], [2, 0.5, -0.2], [], {
      racewayType: 'nm-b',
      walls: [{ id: 'w1', start: [0, 0], end: [4, 0], thickness: 0.14, height: 2.74 }],
    })
    expect(extRes.path.length).toBeGreaterThanOrEqual(2)
  })

  test('B-20, B-21, O-01, O-07, & C-05: CAD safety (octagon boxes, 180° CurvePath reversal, circuitRunColor NaN, small panel interior, formatWireGauge)', () => {
    // O-01: circuitRunColor NaN/Infinity guard
    expect(circuitRunColor(Number.NaN).hex).toMatch(/^#/)
    expect(circuitRunColor(Number.POSITIVE_INFINITY).hex).toMatch(/^#/)

    // O-07: unknown boxType falls back safely
    expect(() => buildElectricalBoxCad('unknown-custom-box' as never)).not.toThrow()

    // B-20: octagon steel box includes cover/connectors & never offsets dimmer/USB/duplex wallplate by 13mm mud ring
    const octCov = buildElectricalBoxCad('4-oct-2.125', { includeCover: true, includeEmtConnectors: true })
    const octBare = buildElectricalBoxCad('4-oct-2.125', { includeCover: false, includeEmtConnectors: false })
    expect(octCov.children.length).toBeGreaterThan(octBare.children.length)
    expect(() => buildDeviceCad({ deviceKind: 'duplex', boxType: '4-oct-2.125' })).not.toThrow()
    expect(() => buildDeviceCad({ deviceKind: 'dimmer', boxType: '4-oct-2.125' })).not.toThrow()
    expect(() => buildDeviceCad({ deviceKind: 'usb-duplex', boxType: '4-oct-2.125' })).not.toThrow()

    // B-21: 180° hairpin reversal in conduit path builds without throwing or NaN
    const hairpin = buildConduitRunCad({
      id: 'hairpin_1',
      path: [
        [0, 1, 0],
        [0, 2, 0],
        [0, 1, 0],
        [1, 1, 0],
      ],
      racewayType: 'emt',
      tradeSize: '3/4"',
      wireGauge: '12',
      voltage: 120,
      circuitNumber: 1,
    })
    expect(hairpin.children.length).toBeGreaterThan(0)

    // O-07 & C-05: small 4-space short/narrow panel interior + kcmil gauge formatting
    const smallSched = buildPanelSchedule(
      { id: 'p_sm', type: 'electrical:panel', name: 'SP-Small', spaces: 4, width: 0.25, height: 0.4, voltageSystem: '120/240V-1P' },
      [{ id: 'd_big', type: 'electrical:device', panelId: 'p_sm', circuitNumber: 1, poles: 2, breakerAmps: 250, wireGauge: '250kcmil', loadVa: 40000, deviceKind: 'dedicated-240v', gfciProtected: true }],
    )
    const interior = buildWiredPanelInteriorCad({
      schedule: smallSched,
      width: 0.25,
      height: 0.4,
      depth: 0.12,
      viewMode: 'cover-off',
    })
    expect(interior.children.length).toBeGreaterThan(0)
    expect(formatWireGauge('12')).toBe('#12 AWG')
    expect(formatWireGauge('300kcmil')).toBe('300kcmil')
  })
})
