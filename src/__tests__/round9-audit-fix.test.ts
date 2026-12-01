import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Box3, Mesh, MeshStandardMaterial, Vector3 } from 'three'
import { electricalAgentOperations } from '../agent-operations'
import { buildConduitRunCad, buildFilletedCurvePath } from '../cad/equipment'
import {
  buildFilletedWireTube,
  buildWiredPanelInteriorCad,
  reconcilePickedPanelMetadata,
} from '../cad/panel-interior'
import {
  auditSceneElectrical,
  extractObstructionBox,
  extractWetFixtures,
  isNonFixtureItem,
} from '../nec/audit'
import { planDeviceAutoConnection, planNecAutoPopulate } from '../nec/autopopulate'
import { extractBonesFramingContext, extractBonesSchematic } from '../nec/framing-interop'
import {
  calculateCommercialLoad,
  calculateResidentialLoad,
  calculateSceneLoad,
  type SceneNodeLike,
} from '../nec/load-calc'
import {
  buildElectricalTakeoff,
  buildPanelSchedule,
  findNextFreePanelCircuit,
  formatPanelScheduleCsv,
} from '../nec/panel-schedule'
import { routeElectricalRun } from '../nec/routing'
import { calculateConduitFill, calculateDeratedAmpacity, minimumConduitSize } from '../nec/sizing'
import type { ConduitTradeSize } from '../nec/tables'
import { electricalPanelRenderDefinition, type ElectricalPanelNode } from '../nodes/panel'
import {
  electricalTransformerRenderDefinition,
  type ElectricalTransformerNode,
} from '../nodes/transformer'
import { activeLevelOf } from '../ui/electrical-panel'

const rootDir = fileURLToPath(new URL('../..', import.meta.url))

describe('Round 9 Audit-Fix Regression Suite (ELC-B1..B6, ELC-O1..O5, ELC-C1..C4)', () => {
  test('ELC-B1: electrical-panel.tsx preserves undefined gfciProtected/afciProtected for room-aware NEC 210.8/210.12 auto-protection and checks level node type', () => {
    const panelUiSrc = fs.readFileSync(path.join(rootDir, 'src/ui/electrical-panel.tsx'), 'utf8')
    expect(panelUiSrc).toContain("nodes[selectedLevelId]?.type === 'level'")
    expect(panelUiSrc).toContain('gfciProtected: catalogSpec?.gfciProtected')
    expect(panelUiSrc).toContain('afciProtected: catalogSpec?.afciProtected')
    expect(panelUiSrc).not.toContain('Boolean(catalogSpec.gfciProtected)')
    expect(panelUiSrc).not.toContain('Boolean(catalogSpec.afciProtected)')

    const scene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [8, 0], thickness: 0.14, height: 2.7 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl_1', start: [8, 0], end: [8, 5], thickness: 0.14, height: 2.7 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl_1', start: [8, 5], end: [0, 5], thickness: 0.14, height: 2.7 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl_1', start: [0, 5], end: [0, 0], thickness: 0.14, height: 2.7 },
      w_mid: { id: 'w_mid', type: 'wall', parentId: 'lvl_1', start: [4, 0], end: [4, 5], thickness: 0.12, height: 2.7 },
      z_kit: {
        id: 'z_kit',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Kitchen',
        category: 'kitchen',
        polygon: [[0, 0], [4, 0], [4, 5], [0, 5]],
      },
      z_bed: {
        id: 'z_bed',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Primary Bedroom',
        category: 'bedroom',
        polygon: [[4, 0], [8, 0], [8, 5], [4, 5]],
      },
      p1: {
        id: 'p1',
        type: 'electrical:panel',
        parentId: 'lvl_1',
        name: 'MDP-1',
        occupancy: 'residential',
        voltageSystem: '120/240V-1P',
        busRatingAmps: 200,
        mainBreakerAmps: 200,
        spaces: 40,
        position: [4.2, 1.52, 0.1],
      },
    }

    const kitOutcome = electricalAgentOperations.electrical_place_device(
      scene as never,
      {
        levelId: 'lvl_1',
        name: 'DUPLEX-KIT',
        position: [2.0, 1.12, 0.08],
        deviceKind: 'duplex',
        occupancy: 'residential',
        panelId: 'p1',
        gfciProtected: undefined,
        afciProtected: undefined,
        autoWire: true,
      },
      { activeLevelId: 'lvl_1' },
    )
    const kitDev = kitOutcome.changes!.create![0]!.node as unknown as Record<string, unknown>
    expect(kitDev.gfciProtected).toBe(true)
    expect(kitDev.afciProtected).toBe(true)

    const bedOutcome = electricalAgentOperations.electrical_place_device(
      scene as never,
      {
        levelId: 'lvl_1',
        name: 'DUPLEX-BED',
        position: [6.0, 0.38, 0.08],
        deviceKind: 'duplex',
        occupancy: 'residential',
        panelId: 'p1',
        gfciProtected: undefined,
        afciProtected: undefined,
        autoWire: true,
      },
      { activeLevelId: 'lvl_1' },
    )
    const bedDev = bedOutcome.changes!.create![0]!.node as unknown as Record<string, unknown>
    expect(bedDev.gfciProtected).toBe(false)
    expect(bedDev.afciProtected).toBe(true)

    // Direct activeLevelOf(nodes, 'w1') invocation: ignores non-level wall ID 'w1' and returns 'lvl_1'
    expect(activeLevelOf(scene as never, 'w1')).toBe('lvl_1')
    expect(activeLevelOf(scene as never, 'lvl_1')).toBe('lvl_1')
    expect(activeLevelOf({ w_only: scene.w1! } as never, 'w_only')).toBeNull()

    // Supply/distribution/switch/luminaire gear in wet/habitable rooms never auto-inherit false GFCI or >20A/multi-pole AFCI
    for (const supplySpec of [
      { kind: 'transfer-switch', poles: 2 as const, amps: 200 },
      { kind: 'solar-inverter', poles: 2 as const, amps: 40 },
      { kind: 'spd', poles: 2 as const, amps: 20 },
      { kind: 'generator-inlet', poles: 2 as const, amps: 50 },
      { kind: 'rapid-shutdown', poles: 2 as const, amps: 40 },
      { kind: 'battery-ess', poles: 2 as const, amps: 60 },
      { kind: 'vfd', poles: 3 as const, amps: 40 },
      { kind: 'motor-load', poles: 2 as const, amps: 30 },
      { kind: 'junction-box', poles: 1 as const, amps: 20 },
    ]) {
      const supplyOut = electricalAgentOperations.electrical_place_device(
        scene as never,
        {
          levelId: 'lvl_1',
          name: `GEAR-${supplySpec.kind}`,
          position: [2.2, 1.4, 0.08], // Inside Kitchen (wet + habitable)
          deviceKind: supplySpec.kind,
          occupancy: 'residential',
          panelId: 'p1',
          poles: supplySpec.poles,
          breakerAmps: supplySpec.amps,
          autoWire: true,
        },
        { activeLevelId: 'lvl_1' },
      )
      const gearNode = supplyOut.changes!.create![0]!.node as unknown as Record<string, unknown>
      expect(gearNode.gfciProtected).toBe(false)
      expect(gearNode.afciProtected).toBe(false)
    }

    // Switches & luminaires in a wet kitchen get 120V 15A/20A AFCI (residential habitable) but NOT GFCI
    const kitSwitchOut = electricalAgentOperations.electrical_place_device(
      scene as never,
      {
        levelId: 'lvl_1',
        name: 'SW-KIT',
        position: [1.5, 1.22, 0.08],
        deviceKind: 'switch-1p',
        occupancy: 'residential',
        panelId: 'p1',
        autoWire: true,
      },
      { activeLevelId: 'lvl_1' },
    )
    const kitSw = kitSwitchOut.changes!.create![0]!.node as unknown as Record<string, unknown>
    expect(kitSw.gfciProtected).toBe(false)
    expect(kitSw.afciProtected).toBe(true)

    // autoWire === false (and scene with no panel yet) still resolves roomName + default gfciProtected/afciProtected
    const { p1: _removedPanel, ...sceneWithoutPanel } = scene
    const unwiredKitOut = electricalAgentOperations.electrical_place_device(
      sceneWithoutPanel as never,
      {
        levelId: 'lvl_1',
        name: 'DUPLEX-UNWIRED-KIT',
        position: [2.0, 1.12, 0.08],
        deviceKind: 'duplex',
        occupancy: 'residential',
        autoWire: false,
      },
      { activeLevelId: 'lvl_1' },
    )
    const unwiredKitDev = unwiredKitOut.changes!.create![0]!.node as unknown as Record<string, unknown>
    expect(unwiredKitOut.result.connectionMode).toBe('none')
    expect(unwiredKitOut.result.roomName).toBe('Kitchen')
    expect((unwiredKitDev.metadata as Record<string, unknown>)?.roomName).toBe('Kitchen')
    expect(unwiredKitDev.gfciProtected).toBe(true)
    expect(unwiredKitDev.afciProtected).toBe(true)

    // Explicit false overrides on gfciProtected/afciProtected are respected even in wet/habitable rooms
    const explicitFalseOut = electricalAgentOperations.electrical_place_device(
      scene as never,
      {
        levelId: 'lvl_1',
        name: 'DUPLEX-EXPLICIT-FALSE',
        position: [2.0, 1.12, 0.08],
        deviceKind: 'duplex',
        occupancy: 'residential',
        gfciProtected: false,
        afciProtected: false,
        autoWire: false,
      },
      { activeLevelId: 'lvl_1' },
    )
    const explicitFalseDev = explicitFalseOut.changes!.create![0]!.node as unknown as Record<string, unknown>
    expect(explicitFalseDev.gfciProtected).toBe(false)
    expect(explicitFalseDev.afciProtected).toBe(false)
  })

  test('ELC-B2: Non-consuming supply/interconnect devices render breaker rows without inflating consumed panel VA or triggering false bus overloads', () => {
    const panel: SceneNodeLike = {
      id: 'p_pv',
      type: 'electrical:panel',
      name: 'MDP-1',
      occupancy: 'residential',
      voltageSystem: '120/240V-1P',
      busRatingAmps: 200,
      mainBreakerAmps: 200,
      mainType: 'main-breaker',
      spaces: 40,
      position: [1, 1.52, 0.1],
    }
    const devices: SceneNodeLike[] = [
      { id: 'd_load', type: 'electrical:device', panelId: 'p_pv', circuitNumber: 1, poles: 1, breakerAmps: 20, loadVa: 1800, deviceKind: 'duplex', gfciProtected: true, afciProtected: true, boxType: 'single-gang-deep', wireGauge: '12', conductorCount: 2, position: [2, 0.4, 0.1] },
      { id: 'd_pv', type: 'electrical:device', panelId: 'p_pv', circuitNumber: 3, poles: 2, breakerAmps: 40, loadVa: 38400, continuous: true, deviceKind: 'solar-inverter', position: [3, 1.4, 0.1] },
      { id: 'd_gen', type: 'electrical:device', panelId: 'p_pv', circuitNumber: 7, poles: 2, breakerAmps: 50, loadVa: 24000, deviceKind: 'generator-inlet', position: [4, 1.1, 0.1] },
      { id: 'd_ats', type: 'electrical:device', panelId: 'p_pv', circuitNumber: 11, poles: 2, breakerAmps: 200, loadVa: 48000, deviceKind: 'transfer-switch', position: [5, 1.4, 0.1] },
      { id: 'd_rsd', type: 'electrical:device', panelId: 'p_pv', circuitNumber: 15, poles: 2, breakerAmps: 40, loadVa: 9600, deviceKind: 'rapid-shutdown', position: [6, 1.4, 0.1] },
      { id: 'd_spd', type: 'electrical:device', panelId: 'p_pv', circuitNumber: 19, poles: 2, breakerAmps: 20, loadVa: 4800, deviceKind: 'spd', position: [1.5, 1.4, 0.1] },
    ]

    const schedule = buildPanelSchedule(panel, devices)
    expect(schedule.usedSpaces).toBe(1 + 2 * 5) // 1P load + 5x 2P supply/protective breakers all rendered!
    expect(schedule.rows.find((r) => r.leftCircuit === 3)?.left?.deviceIds).toEqual(['d_pv'])
    expect(schedule.rows.find((r) => r.leftCircuit === 3)?.left?.loadVa).toBe(0)
    expect(schedule.rows.find((r) => r.leftCircuit === 7)?.left?.loadVa).toBe(0)
    expect(schedule.totalConnectedVa).toBe(1800)
    expect(schedule.phaseVa.A).toBe(1800)
    expect(schedule.phaseVa.B).toBe(0)

    const sceneMap: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', height: 2.7 },
      p_pv: { ...panel, parentId: 'lvl' },
    }
    for (const d of devices) sceneMap[d.id] = { ...d, parentId: 'lvl' }
    const report = auditSceneElectrical(sceneMap)
    expect(report.findings.filter((f) => f.category === 'panel-load' && f.severity === 'error')).toHaveLength(0)
  })

  test('ELC-B3: calculateCommercialLoad and >400A calculateResidentialLoad enforce NEC 240.4(B)/(C) breakerAmps and Ch. 9 fallback conduit', () => {
    // 305A continuous/total commercial load -> minimumServiceAmps = 400A -> 350kcmil (310A, maxOcpd 350A) is over-fused on 400A; must pick >= 500kcmil (380A -> 400A OCPD)
    const comm = calculateCommercialLoad({
      squareFootage: 1000,
      buildingType: 'office',
      voltageSystem: '120/208V-3P',
      continuousLighting: false,
      dedicatedLoads: [{ name: 'Data Hall', va: 108600, continuous: false }], // ~301.4A + lighting -> ~305A -> 400A service
    })
    expect(comm.minimumServiceAmps).toBe(400)
    const commAmpCheck = calculateDeratedAmpacity({
      wireGauge: comm.recommendedFeederGauge,
      material: 'cu',
      terminalRating: '75C',
      loadAmps: comm.lineCurrentAmps,
      breakerAmps: comm.minimumServiceAmps,
    })
    expect(commAmpCheck.breakerCompliant).toBe(true)
    expect(comm.recommendedFeederGauge).toBe('500kcmil')

    // >400A residential load -> minimumServiceAmps = 600A -> passes breakerAmps and sizes EMT conduit dynamically via minimumConduitSize
    const resLarge = calculateResidentialLoad({
      squareFootage: 8500,
      method: 'standard',
      appliances: [
        { name: 'Pool Heater', watts: 36000, category: 'fixed' },
        { name: 'Snow Melt', watts: 36000, category: 'fixed' },
        { name: 'Dual EVSE', watts: 19200, category: 'evse' },
      ],
    })
    expect(resLarge.minimumServiceAmps).toBe(600)
    expect(resLarge.recommendedWireGauge).toBe('750kcmil')
    const expectedConduit =
      minimumConduitSize({
        conduitType: 'EMT',
        conductors: [{ gauge: resLarge.recommendedWireGauge, count: 3 }],
      }) ?? '4"'
    expect(resLarge.recommendedConduit).toBe(expectedConduit)
    const conduitFill = calculateConduitFill({
      conduitType: 'emt',
      tradeSize: resLarge.recommendedConduit as ConduitTradeSize,
      conductors: [{ gauge: resLarge.recommendedWireGauge, count: 3 }],
    })
    expect(conduitFill.compliant).toBe(true)
  })

  test('ELC-B4: auditSceneElectrical and electrical_route_circuit use actual conduit outer radius and ignore self furnishingSourceId obstacles', () => {
    const baseScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 3.0 },
      p1: {
        id: 'p1',
        type: 'electrical:panel',
        parentId: 'lvl_1',
        occupancy: 'commercial',
        voltageSystem: '120/208V-3P',
        position: [0, 1.5, 0],
        height: 1.0,
      },
      // Beam spanning X at Z = 2.0, Y = [1.90..2.10], Z = [1.95..2.05]
      beam_1: {
        id: 'beam_1',
        type: 'structural:beam',
        parentId: 'lvl_1',
        start: [-2, 2.0],
        end: [4, 2.0],
        elevationM: 2.1,
        depthM: 0.2,
        widthM: 0.1,
      },
      dev_furn: {
        id: 'dev_furn',
        type: 'electrical:device',
        parentId: 'lvl_1',
        panelId: 'p1',
        circuitNumber: 2,
        poles: 2,
        breakerAmps: 50,
        loadVa: 9600,
        deviceKind: 'evse',
        position: [0, 1.2, 4.0],
        metadata: { furnishingSourceId: 'cat_ev_1' },
      },
      // Obstacle with nodeId matching furnishingSourceId at target endpoint
      cat_ev_1: {
        id: 'cat_ev_1',
        type: 'hvac:equipment',
        equipmentKind: 'erv-ventilator',
        parentId: 'lvl_1',
        position: [0, 1.2, 4.0],
        width: 0.5,
        height: 0.5,
        depth: 0.5,
      },
    }

    // Direct path at Y = 2.18 passes 0.08m above beam_1 top (2.10).
    // With 3/4" conduit (radius 0.015 + 0.05 clearance = 0.065m < 0.08m): 0 clashes.
    // With 4" conduit (OD 0.114 -> radius 0.057 + 0.05 clearance = 0.107m > 0.08m): MUST flag clash!
    const manual4InScene: Record<string, SceneNodeLike> = {
      ...baseScene,
      run_4in: {
        id: 'run_4in',
        type: 'electrical:conduit-run',
        parentId: 'lvl_1',
        panelId: 'p1',
        targetDeviceId: 'dev_furn',
        circuitNumber: 2,
        occupancy: 'commercial',
        racewayType: 'emt',
        tradeSize: '4"',
        wireGauge: '6',
        path: [
          [0, 2.0, 0],
          [0, 2.18, 0],
          [0, 2.18, 4.0],
          [0, 1.2, 4.0],
        ],
      },
    }
    const auditClash = auditSceneElectrical(manual4InScene)
    const beamClash = auditClash.findings.find(
      (f) => f.category === 'trade-clash' && f.nodeIds.includes('beam_1'),
    )
    expect(beamClash).toBeDefined()
    // Self-obstacle cat_ev_1 (matched via furnishingSourceId) must NOT be flagged!
    expect(
      auditClash.findings.some((f) => f.category === 'trade-clash' && f.nodeIds.includes('cat_ev_1')),
    ).toBe(false)

    // Routing via electrical_route_circuit with tradeSize: '4"' detours cleanly with 0 clashes in audit
    const routed = electricalAgentOperations.electrical_route_circuit(
      baseScene as never,
      {
        panelId: 'p1',
        targetDeviceId: 'dev_furn',
        racewayType: 'emt',
        tradeSize: '4"',
        preferredChaseY: 2.18,
      },
      { activeLevelId: 'lvl_1' },
    )
    const createdRun = routed.changes!.create![0]!.node as unknown as SceneNodeLike
    const postRouteAudit = auditSceneElectrical({ ...baseScene, [createdRun.id]: createdRun })
    expect(postRouteAudit.findings.filter((f) => f.category === 'trade-clash')).toHaveLength(0)

    // Commercial 200A transfer-switch placed via electrical_place_device / planDeviceAutoConnection
    // upsizes EMT to 1-1/2" (3x #3/0 THHN = 0.8037 sq in <= 0.8144 sq in; radius 0.022m > 0.015m), ignores self mepSourceNodeId/furnishingSourceId, and yields 0 trade-clash errors
    const commAtsOut = electricalAgentOperations.electrical_place_device(
      baseScene as never,
      {
        levelId: 'lvl_1',
        name: 'ATS-200A',
        position: [0, 1.45, 4.0],
        deviceKind: 'transfer-switch',
        occupancy: 'commercial',
        panelId: 'p1',
        poles: 2,
        breakerAmps: 200,
        loadVa: 0,
        furnishingSourceId: 'cat_ev_1',
        preferredChaseY: undefined,
        autoWire: true,
      } as never,
      { activeLevelId: 'lvl_1' },
    )
    const atsDev = commAtsOut.changes!.create![0]!.node as unknown as SceneNodeLike
    const atsRun = commAtsOut.changes!.create![1]!.node as unknown as SceneNodeLike
    expect(atsRun.tradeSize).toBe('1-1/2"')
    const atsAudit = auditSceneElectrical({
      ...baseScene,
      [atsDev.id]: atsDev,
      [atsRun.id]: atsRun,
    })
    expect(atsAudit.findings.filter((f) => f.category === 'trade-clash')).toHaveLength(0)

    // planDeviceAutoConnection directly respects conduitRadiusM > 0.015 (2" EMT for 4/0, radius 0.028m > 0.08m - 0.05m? 0.078m, or 250kcmil -> 2") and self source obstacle exclusion
    const directConn = planDeviceAutoConnection(
      baseScene,
      {
        id: 'ats_direct',
        name: 'ATS Direct',
        position: [0, 1.45, 4.0],
        deviceKind: 'transfer-switch',
        occupancy: 'commercial',
        panelId: 'p1',
        poles: 2,
        breakerAmps: 225,
        loadVa: 0,
        continuous: false,
        boxType: '4-11-16-2.125',
        wireGauge: '4/0',
        conductorCount: 2,
        furnishingSourceId: 'cat_ev_1',
      },
      { levelId: 'lvl_1', preferredChaseY: 2.18 },
    )
    expect(directConn.run?.tradeSize).toBe('2"')
    const directAudit = auditSceneElectrical({
      ...baseScene,
      ats_direct: {
        id: 'ats_direct',
        type: 'electrical:device',
        parentId: 'lvl_1',
        panelId: 'p1',
        circuitNumber: directConn.circuitNumber,
        poles: 2,
        breakerAmps: 225,
        loadVa: 0,
        deviceKind: 'transfer-switch',
        position: [0, 1.45, 4.0],
        metadata: { furnishingSourceId: 'cat_ev_1' },
      },
      ats_direct_run: {
        id: 'ats_direct_run',
        type: 'electrical:conduit-run',
        parentId: 'lvl_1',
        panelId: 'p1',
        targetDeviceId: 'ats_direct',
        circuitNumber: directConn.circuitNumber,
        occupancy: 'commercial',
        racewayType: 'emt',
        tradeSize: directConn.run!.tradeSize,
        wireGauge: directConn.run!.wireGauge,
        path: directConn.run!.path,
      },
    })
    expect(directAudit.findings.filter((f) => f.category === 'trade-clash')).toHaveLength(0)

    // Second-pass detour in electrical_route_circuit re-evaluates tradeSize via calculateConduitFill when crossing 24" nipple or upsizing wireGauge:
    // 3x #4/0 THHN (0.9711 sq in) fits in 1-1/2" EMT at 60% nipple fill (<= 24" straight 0.58m = 22.8"),
    // then 1-1/2" (radius 0.022 + 0.05 = 0.072m > 0.068m lateral gap) detours > 24" (40% fill -> must re-upsize tradeSize to 2"!)
    const nippleDetourScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 3.0 },
      p_nip: {
        id: 'p_nip',
        type: 'electrical:panel',
        parentId: 'lvl_1',
        occupancy: 'commercial',
        voltageSystem: '120/208V-3P',
        position: [0, 1.5, 0],
        height: 1.0, // startPt = [0, 2.0, 0]
      },
      beam_nip: {
        id: 'beam_nip',
        type: 'hvac:equipment',
        equipmentKind: 'erv-ventilator',
        parentId: 'lvl_1',
        position: [0.568, 1.5, 0.29],
        width: 1.0, // X = [0.068 .. 1.068] -> 0.068m from X=0 (> 0.065m for 3/4", < 0.072m for 1-1/2")
        height: 1.0, // Y = [1.5 .. 2.5] -> forces >= 0.5m vertical/lateral detour (> 24" total)
        depth: 0.2,
      },
      dev_nip: {
        id: 'dev_nip',
        type: 'electrical:device',
        parentId: 'lvl_1',
        panelId: 'p_nip',
        circuitNumber: 1,
        poles: 2,
        breakerAmps: 225,
        loadVa: 40000,
        deviceKind: 'transfer-switch',
        position: [0, 2.0, 0.58],
      },
    }
    const nipRouted = electricalAgentOperations.electrical_route_circuit(
      nippleDetourScene as never,
      {
        panelId: 'p_nip',
        targetDeviceId: 'dev_nip',
        racewayType: 'emt',
        preferredChaseY: 2.0,
      },
      { activeLevelId: 'lvl_1' },
    )
    const nipRun = nipRouted.changes!.create![0]!.node as unknown as SceneNodeLike
    expect(nipRun.tradeSize).toBe('2"')
    const nipAudit = auditSceneElectrical({ ...nippleDetourScene, [nipRun.id]: nipRun })
    expect(nipAudit.findings.filter((f) => f.category === 'conduit-fill')).toHaveLength(0)
    expect(nipAudit.findings.filter((f) => f.category === 'trade-clash')).toHaveLength(0)
  })

  test('ELC-B5: buildFilletedCurvePath and buildFilletedWireTube guard collinear forward and 180° hairpin reversals with zero NaN vertices', () => {
    // 1. Collinear forward points skip redundant fillet Bezier
    const collinearCurve = buildFilletedCurvePath(
      [new Vector3(0, 0, 0), new Vector3(0.5, 0, 0), new Vector3(1.0, 0, 0)],
      0.08,
    )
    expect(collinearCurve.curves.length).toBe(1)

    // 1b. Shallow dogleg with dot > 0.9995 (e.g. cos(1.4°) ≈ 0.9997) that deviates laterally > 1e-4 preserves vertex instead of dropping it
    const shallowDogleg = [
      new Vector3(0, 0, 0),
      new Vector3(5, 0.12, 0),
      new Vector3(10, 0.36, 0),
    ]
    const doglegCurve = buildFilletedCurvePath(shallowDogleg, 0.08)
    expect(doglegCurve.curves.length).toBe(2)
    const doglegMid = doglegCurve.curves[0]!.getPoint(1)
    expect(doglegMid.x).toBeCloseTo(5, 3)
    expect(doglegMid.y).toBeCloseTo(0.12, 3)

    // 2. Exact 180° (dot === -1.0) and near-180° hairpin reversals preserve full apex extent and emit zero NaNs in TubeGeometry
    const hairpinExact = [new Vector3(0, 0, 0), new Vector3(1.0, 0, 0), new Vector3(0, 0, 0)]
    const hairpinNear = [new Vector3(0, 0, 0), new Vector3(1.0, 0, 0), new Vector3(0, 0.004, 0)]

    const curveExact = buildFilletedCurvePath(hairpinExact, 0.08)
    expect(curveExact.curves.length).toBe(2)

    const exactConduitGroup = buildConduitRunCad({
      id: 'hairpin_exact_run',
      path: hairpinExact.map((p) => [p.x, p.y, p.z] as const),
      racewayType: 'emt',
      tradeSize: '3/4"',
      wireGauge: '12',
      voltage: 120,
    })
    let exactChecked = 0
    exactConduitGroup.traverse((obj) => {
      if (obj instanceof Mesh) {
        const posAttr = obj.geometry.getAttribute('position')
        const normAttr = obj.geometry.getAttribute('normal')
        if (posAttr) {
          for (let i = 0; i < posAttr.array.length; i++) {
            expect(Number.isFinite(posAttr.array[i])).toBe(true)
            exactChecked++
          }
        }
        if (normAttr) {
          for (let i = 0; i < normAttr.array.length; i++) {
            expect(Number.isFinite(normAttr.array[i])).toBe(true)
          }
        }
      }
    })
    expect(exactChecked).toBeGreaterThan(0)
    expect(new Box3().setFromObject(exactConduitGroup).max.x).toBeGreaterThan(0.99)

    const conduitGroup = buildConduitRunCad({
      id: 'hairpin_run',
      path: [
        [0, 0, 0],
        [1.0, 0, 0],
        [0, 0.004, 0],
      ],
      racewayType: 'emt',
      tradeSize: '3/4"',
      wireGauge: '12',
      voltage: 120,
    })
    let checkedVertices = 0
    conduitGroup.traverse((obj) => {
      if (obj instanceof Mesh) {
        const posAttr = obj.geometry.getAttribute('position')
        const normAttr = obj.geometry.getAttribute('normal')
        if (posAttr) {
          for (let i = 0; i < posAttr.array.length; i++) {
            expect(Number.isFinite(posAttr.array[i])).toBe(true)
            checkedVertices++
          }
        }
        if (normAttr) {
          for (let i = 0; i < normAttr.array.length; i++) {
            expect(Number.isFinite(normAttr.array[i])).toBe(true)
          }
        }
      }
    })
    expect(checkedVertices).toBeGreaterThan(0)
    const conduitBox = new Box3().setFromObject(conduitGroup)
    expect(conduitBox.max.x).toBeGreaterThan(0.99)

    const wireMat = new MeshStandardMaterial({ color: 0xffffff })
    const wireMesh = buildFilletedWireTube(hairpinNear, 0.004, wireMat, 0.016)
    expect(wireMesh).not.toBeNull()
    const wPos = wireMesh!.geometry.getAttribute('position')
    for (let i = 0; i < wPos.array.length; i++) {
      expect(Number.isFinite(wPos.array[i])).toBe(true)
    }
    const wireBox = new Box3().setFromObject(wireMesh!)
    expect(wireBox.max.x).toBeGreaterThan(0.99)
  })

  test('ELC-B6: Cross-plugin catalog:sku-item & furnishings:* wet fixtures, NEC 110.26(A) working space, Autel EVSE, dedicated appliances, and null-demand MEP fallback', () => {
    // 1. extractObstructionBox & extractWetFixtures handle catalog:sku-item customDimensionsMm / metadata.dimensionsMm & furnishings widthM/heightM/depthM
    const catTub: SceneNodeLike = {
      id: 'cat_tub',
      type: 'catalog:sku-item',
      name: 'Kohler Alcove Soaking Bathtub',
      position: [1.5, 0, 1.0],
      customDimensionsMm: [1524, 508, 813],
    }
    const furnBookcase: SceneNodeLike = {
      id: 'furn_bookcase',
      type: 'furnishings:item',
      name: 'Tall Oak Bookcase',
      position: [1.0, 0, 0.6],
      widthM: 0.9,
      heightM: 2.0,
      depthM: 0.4,
    }
    const tubBox = extractObstructionBox(catTub)!
    expect(tubBox.max[0] - tubBox.min[0]).toBeCloseTo(1.524, 3)
    expect(tubBox.max[1] - tubBox.min[1]).toBeCloseTo(0.508, 3)
    const bookcaseBox = extractObstructionBox(furnBookcase)!
    expect(bookcaseBox.max[0] - bookcaseBox.min[0]).toBeCloseTo(0.9, 3)
    expect(bookcaseBox.max[1] - bookcaseBox.min[1]).toBeCloseTo(2.0, 3)

    const wetList = extractWetFixtures({ cat_tub: catTub })
    expect(wetList).toHaveLength(1)
    expect(wetList[0]!.kind).toBe('tub-shower')

    // 2. Audit flags NEC 110.26(A) working space intrusion from furnishings:item and catalog:sku-item
    const wsScene: Record<string, SceneNodeLike> = {
      lvl: { id: 'lvl', type: 'level', height: 2.7 },
      panel_1: {
        id: 'panel_1',
        type: 'electrical:panel',
        parentId: 'lvl',
        position: [1.0, 1.52, 0.1],
        rotation: 0,
      },
      furn_bookcase: { ...furnBookcase, parentId: 'lvl' },
    }
    const wsAudit = auditSceneElectrical(wsScene)
    expect(
      wsAudit.findings.some(
        (f) => f.codeRef === 'NEC 110.26(A)' && f.nodeIds.includes('furn_bookcase'),
      ),
    ).toBe(true)

    // 3. Auto-populate places panel clear of catalog/furnishing obstructions, wires AUT-MAXI-50A EVSE,
    //    wires dedicated catalog range/dryer/water-heater/condenser, and falls back on electricalDemand: null for inherently electric MEP!
    const houseScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.75 },
      w_n: { id: 'w_n', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [12, 0], thickness: 0.16, height: 2.75 },
      w_s: { id: 'w_s', type: 'wall', parentId: 'lvl_1', start: [0, 8], end: [12, 8], thickness: 0.16, height: 2.75 },
      w_w: { id: 'w_w', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [0, 8], thickness: 0.16, height: 2.75 },
      w_e: { id: 'w_e', type: 'wall', parentId: 'lvl_1', start: [12, 0], end: [12, 8], thickness: 0.16, height: 2.75 },
      w_mid: { id: 'w_mid', type: 'wall', parentId: 'lvl_1', start: [6, 0], end: [6, 8], thickness: 0.12, height: 2.75 },
      d_mid: { id: 'd_mid', type: 'door', parentId: 'w_mid', wallId: 'w_mid', position: [6, 0, 4], width: 0.9, height: 2.1 },
      z_kit: {
        id: 'z_kit',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Kitchen',
        category: 'kitchen',
        polygon: [[0.1, 0.1], [5.9, 0.1], [5.9, 7.9], [0.1, 7.9]],
      },
      z_gar: {
        id: 'z_gar',
        type: 'zone',
        parentId: 'lvl_1',
        name: 'Garage',
        category: 'garage',
        polygon: [[6.1, 0.1], [11.9, 0.1], [11.9, 7.9], [6.1, 7.9]],
      },
      // Autel MaxiCharger SKU with AUT-MAXI-50A prefix
      cat_autel: {
        id: 'cat_autel',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'AUT-MAXI-50A',
        name: 'Wall Charger Unit',
        roomName: 'Garage',
        position: [11.6, 1.2, 2.0],
        rotation: -Math.PI / 2,
      },
      // Catalog Electric Range
      cat_range: {
        id: 'cat_range',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'GE-JB645RKSS',
        name: 'GE 30" Free-Standing Electric Range',
        roomName: 'Kitchen',
        position: [2.5, 0, 0.45],
        metadata: { dimensionsMm: [762, 914, 711], recipeId: 'appliance-electric-range' },
      },
      // Catalog Electric Dryer
      cat_dryer: {
        id: 'cat_dryer',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'LG-DLE3400W',
        name: 'LG 7.4 cu ft Electric Dryer',
        roomName: 'Garage',
        position: [8.5, 0, 0.45],
        metadata: { dimensionsMm: [686, 983, 762], recipeId: 'appliance-electric-dryer' },
      },
      // Inherently electric plumbing equipment with explicit `electricalDemand: null` (stale inspector switch from gas -> electric)
      wh_null_demand: {
        id: 'wh_null_demand',
        type: 'plumbing:equipment',
        equipmentKind: 'water-heater-tank-electric',
        watts: 4500,
        parentId: 'lvl_1',
        position: [10.8, 0, 6.8],
        electricalDemand: null,
      },
      // Passive backflow-preventer with null demand must NOT get wired
      bfp_passive: {
        id: 'bfp_passive',
        type: 'plumbing:equipment',
        equipmentKind: 'backflow-preventer',
        parentId: 'lvl_1',
        position: [11.2, 0.5, 5.5],
        electricalDemand: null,
      },
    }

    const plan = planNecAutoPopulate(houseScene, { levelId: 'lvl_1', occupancy: 'residential' })
    const autelDev = plan.devices.find((d) => d.furnishingSourceId === 'cat_autel')
    expect(autelDev).toBeDefined()
    expect(autelDev!.deviceKind).toBe('evse')
    expect(autelDev!.poles).toBe(2)

    const rangeDev = plan.devices.find((d) => d.furnishingSourceId === 'cat_range')
    expect(rangeDev).toBeDefined()
    expect(rangeDev!.deviceKind).toBe('dedicated-240v')
    expect(rangeDev!.poles).toBe(2)
    expect(rangeDev!.breakerAmps).toBe(50)
    // Unrated catalog-range defaults loadVa to 9600 so NEC Table 220.55 Col. C yields 8000 VA (not double-derated 6400 VA)
    expect(rangeDev!.loadVa).toBe(9600)
    const rangeDemandCheck = calculateResidentialLoad({
      squareFootage: 1500,
      appliances: [{ name: rangeDev!.name, watts: rangeDev!.loadVa, category: 'range' }],
    })
    expect(rangeDemandCheck.applianceDetails[0]?.demandedVa).toBe(8000)

    const dryerDev = plan.devices.find((d) => d.furnishingSourceId === 'cat_dryer')
    expect(dryerDev).toBeDefined()
    expect(dryerDev!.deviceKind).toBe('dedicated-240v')
    expect(dryerDev!.poles).toBe(2)
    expect(dryerDev!.breakerAmps).toBe(30)

    const whDev = plan.devices.find((d) => d.mepSourceNodeId === 'wh_null_demand')
    expect(whDev).toBeDefined()
    expect(whDev!.poles).toBe(2)
    expect(whDev!.breakerAmps).toBe(30)

    expect(plan.devices.some((d) => d.mepSourceNodeId === 'bfp_passive')).toBe(false)

    // Materialize auto-populated scene and verify 0 NEC audit errors
    const out = electricalAgentOperations.electrical_autopopulate_nec(
      houseScene as never,
      { levelId: 'lvl_1', occupancy: 'residential', includeWiring: true },
      { activeLevelId: 'lvl_1' },
    )
    const fullScene: Record<string, SceneNodeLike> = { ...houseScene }
    for (const c of out.changes?.create ?? []) {
      const n = c.node as unknown as SceneNodeLike
      fullScene[n.id] = n
    }
    const fullAudit = auditSceneElectrical(fullScene)
    expect(fullAudit.errorCount).toBe(0)

    // Phase 4 Delta Verification:
    // (a) Washers (`LG-WM4000HBA`, `SAM-WF45T6000`, `WHP-WFW5605MC`) with shared `appliance-washer-dryer` recipe,
    //     Cooktop Base Cabinet (`KM-3DB36-SHK`), and Gas/Propane/LP appliances are NOT wired as 240V circuits,
    //     while Dual-Fuel Range and high-wattage Range (>50A) / Dryer (>30A) ARE properly sized!
    const catalogFilterScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.75 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [10, 0], thickness: 0.16, height: 2.75 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl_1', start: [10, 0], end: [10, 6], thickness: 0.16, height: 2.75 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl_1', start: [10, 6], end: [0, 6], thickness: 0.16, height: 2.75 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl_1', start: [0, 6], end: [0, 0], thickness: 0.16, height: 2.75 },
      z_kit: { id: 'z_kit', type: 'zone', parentId: 'lvl_1', name: 'Kitchen', category: 'kitchen', polygon: [[0.1, 0.1], [9.9, 0.1], [9.9, 5.9], [0.1, 5.9]] },
      washer_lg: {
        id: 'washer_lg',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'LG-WM4000HBA',
        name: 'LG 27" 4.5 cu.ft. Ultra-Large Front-Load Washer',
        position: [1.2, 0, 0.5],
        metadata: { recipeId: 'appliance-washer-dryer' },
      },
      washer_sam: {
        id: 'washer_sam',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'SAM-WF45T6000',
        name: 'Samsung 27" 4.5 cu.ft. Vibration-Reduction Washer',
        position: [2.2, 0, 0.5],
        metadata: { recipeId: 'appliance-washer-dryer' },
      },
      cab_cooktop: {
        id: 'cab_cooktop',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'KM-3DB36-SHK',
        name: 'KraftMaid 36" 3-Drawer Heavy-Duty Cooktop Base Cabinet (3DB36)',
        position: [3.5, 0, 0.45],
        metadata: { recipeId: 'cabinet-drawer-base', dimensionsMm: [914, 876, 610] },
      },
      gas_wh: {
        id: 'gas_wh',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'AOS-GCR50',
        name: 'A.O. Smith Signature 50-Gal Tall Gas 50-Gallon Residential Storage Water Heater',
        position: [5.0, 0, 0.5],
        metadata: { recipeId: 'fixture-water-heater' },
      },
      gas_range: {
        id: 'gas_range',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'GE-PGS930YPFS',
        name: 'GE Profile 30" Gas 5-Burner Slide-In Range',
        position: [6.2, 0, 0.5],
        metadata: { recipeId: 'appliance-range-30in' },
      },
      gas_dryer: {
        id: 'gas_dryer',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'LG-DLGX4001B',
        name: 'LG 7.4 cu.ft. Gas Steam Dryer',
        position: [7.4, 0, 0.5],
        metadata: { recipeId: 'appliance-washer-dryer' },
      },
      dual_fuel_pro: {
        id: 'dual_fuel_pro',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'WOLF-DF48650',
        name: '48" Pro Dual-Fuel Range',
        wattageW: 14400,
        position: [8.8, 0, 0.5],
        metadata: { recipeId: 'appliance-range-48in' },
      },
      heavy_dryer: {
        id: 'heavy_dryer',
        type: 'catalog:sku-item',
        parentId: 'lvl_1',
        sku: 'COM-DRY-8400',
        name: 'Commercial Electric Clothes Dryer',
        wattageW: 8400,
        position: [8.8, 0, 4.8],
        metadata: { recipeId: 'appliance-washer-dryer' },
      },
    }
    const filterPlan = planNecAutoPopulate(catalogFilterScene, {
      levelId: 'lvl_1',
      occupancy: 'residential',
      includeLighting: false,
    })
    for (const excludedId of ['washer_lg', 'washer_sam', 'cab_cooktop', 'gas_wh', 'gas_range', 'gas_dryer']) {
      expect(filterPlan.devices.some((d) => d.furnishingSourceId === excludedId)).toBe(false)
    }
    const proRangeDev = filterPlan.devices.find((d) => d.furnishingSourceId === 'dual_fuel_pro')
    expect(proRangeDev?.breakerAmps).toBe(60)
    const heavyDryerDev = filterPlan.devices.find((d) => d.furnishingSourceId === 'heavy_dryer')
    expect(heavyDryerDev?.breakerAmps).toBe(35)

    // Cooktop Base Cabinet (`KM-3DB36-SHK`) is excluded from extractWetFixtures ('stove') and never blocks 44" countertop GFCI under NEC 210.52(C)
    expect(isNonFixtureItem(catalogFilterScene.cab_cooktop!)).toBe(true)
    expect(extractWetFixtures({ cab_cooktop: catalogFilterScene.cab_cooktop! })).toHaveLength(0)
    const cabCounterAudit = auditSceneElectrical({
      lvl_1: catalogFilterScene.lvl_1!,
      z_kit: catalogFilterScene.z_kit!,
      cab_cooktop: catalogFilterScene.cab_cooktop!,
      gfci_counter: {
        id: 'gfci_counter',
        type: 'electrical:device',
        parentId: 'lvl_1',
        deviceKind: 'gfci',
        gfciProtected: true,
        afciProtected: true,
        position: [3.5, 1.12, 0.12],
      },
    })
    expect(cabCounterAudit.findings.some((f) => f.codeRef.includes('210.52(C)'))).toBe(false)

    // (b) Flat floor coverings / grates / flooring SKUs are excluded from NEC 110.26(A), while furnishings:plant (>0.15m) IS enforced!
    const plantSpecimen: SceneNodeLike = {
      id: 'plant_ficus',
      type: 'furnishings:plant',
      parentId: 'lvl',
      position: [1.0, 0, 0.6],
      heightM: 1.8,
      canopyRadiusM: 0.45,
      maturity: 'specimen', // 1.28x scale
    }
    const plantBox = extractObstructionBox(plantSpecimen)!
    expect(plantBox.max[1] - plantBox.min[1]).toBeCloseTo(1.8 * 1.28, 3)
    expect(plantBox.max[0] - plantBox.min[0]).toBeCloseTo(0.45 * 2 * 1.28, 3)
    // Tiny groundcover <= 0.15m is ignored
    expect(
      extractObstructionBox({
        id: 'plant_moss',
        type: 'furnishings:plant',
        position: [1.0, 0, 0.6],
        heightM: 0.1,
        canopyRadiusM: 0.3,
      }),
    ).toBeNull()

    const floorAndPlantWsAudit = auditSceneElectrical({
      lvl: { id: 'lvl', type: 'level', height: 2.7 },
      panel_1: wsScene.panel_1!,
      rug_1: {
        id: 'rug_1',
        type: 'furnishings:item',
        parentId: 'lvl',
        itemKind: 'area-rug-rect',
        isFloorCovering: true,
        position: [1.0, 0, 0.5],
        widthM: 2.4,
        depthM: 1.8,
        heightM: 0.02,
      },
      grate_1: {
        id: 'grate_1',
        type: 'furnishings:item',
        parentId: 'lvl',
        itemKind: 'vent-grate-floor-brass',
        position: [1.0, 0, 0.4],
        widthM: 0.3,
        depthM: 0.15,
        heightM: 0.015,
      },
      floor_sku: {
        id: 'floor_sku',
        type: 'catalog:sku-item',
        parentId: 'lvl',
        position: [1.0, 0, 0.5],
        metadata: { recipeId: 'surfaces-oak-flooring', dimensionsMm: [1200, 14, 190] },
      },
      plant_ficus: plantSpecimen,
    })
    const wsNodeIds = floorAndPlantWsAudit.findings
      .filter((f) => f.codeRef === 'NEC 110.26(A)')
      .flatMap((f) => f.nodeIds)
    expect(wsNodeIds).toContain('plant_ficus')
    expect(wsNodeIds).not.toContain('rug_1')
    expect(wsNodeIds).not.toContain('grate_1')
    expect(wsNodeIds).not.toContain('floor_sku')
  })

  test('ELC-O1 & ELC-O2: PanelInteriorView metadata reconciliation, narrow 0.25m panel gutter bounds, and panel/transformer geometryKeys', () => {
    const panelA: SceneNodeLike = {
      id: 'p_int',
      type: 'electrical:panel',
      occupancy: 'residential',
      voltageSystem: '120/240V-1P',
      busRatingAmps: 200,
      mainBreakerAmps: 200,
      mainType: 'main-breaker',
      spaces: 20,
    }
    const sched200 = buildPanelSchedule(panelA, [])
    const sched400Mlo = buildPanelSchedule(
      { ...panelA, busRatingAmps: 400, mainBreakerAmps: 400, mainType: 'mlo', voltageSystem: '120/208V-3P' },
      [],
    )

    const reconciledMain = reconcilePickedPanelMetadata(
      { kind: 'breaker', description: '200A Main Circuit Breaker', breakerAmps: 200, poles: 2 },
      sched400Mlo,
      null,
    )
    expect(reconciledMain.nextMeta?.breakerAmps).toBe(400)
    expect(reconciledMain.nextMeta?.poles).toBe(3)
    expect(reconciledMain.nextMeta?.description).toBe('400A Main Lugs Only (MLO)')

    const reconciledBus = reconcilePickedPanelMetadata(
      { kind: 'busbar', description: '200A Copper Phase Busbar (L1)' },
      sched400Mlo,
      null,
    )
    expect(reconciledBus.nextMeta?.description).toBe('400A Copper Phase Busbar (A)')

    // Verify PanelInteriorView keeps setSelectedCircuit(nextCircuit) outside setPickedMeta updater,
    // and reconcilePickedPanelMetadata refreshes voltage/occupancy/protection-dependent phaseLabel/conductorLabel/description
    const panelIntViewSrc = fs.readFileSync(
      path.join(rootDir, 'src/ui/panel-interior-view.tsx'),
      'utf8',
    )
    expect(panelIntViewSrc).not.toContain('setPickedMeta((prev) =>')

    const sched480Comm = buildPanelSchedule(
      {
        ...panelA,
        occupancy: 'commercial',
        voltageSystem: '277/480V-3P',
        busRatingAmps: 400,
        mainBreakerAmps: 400,
      },
      [
        {
          id: 'd_ckt1',
          type: 'electrical:device',
          panelId: 'p_int',
          name: 'High-Bay Row 1',
          circuitNumber: 1,
          poles: 1,
          breakerAmps: 20,
          wireGauge: '10',
          loadVa: 1800,
          gfciProtected: true,
          afciProtected: true,
        },
      ],
    )
    const hotReconciled = reconcilePickedPanelMetadata(
      {
        kind: 'wire-hot',
        circuitNumber: 1,
        description: 'Old Light',
        poles: 1,
        breakerAmps: 15,
        wireGauge: '14',
        phaseLabel: 'L1',
        conductorLabel: 'Leg L1 (Black 120V) (#14 AWG)',
      },
      sched480Comm,
      1,
    )
    expect(hotReconciled.nextMeta?.phaseLabel).toBe('A')
    expect(hotReconciled.nextMeta?.conductorLabel).toBe('Phase A (Brown 277V) (#10 AWG)')
    expect(hotReconciled.nextMeta?.description).toBe('High-Bay Row 1')

    const neutralReconciled = reconcilePickedPanelMetadata(
      {
        kind: 'wire-neutral',
        circuitNumber: 1,
        wireGauge: '14',
        conductorLabel: 'White Neutral (#14 AWG)',
      },
      sched480Comm,
      1,
    )
    expect(neutralReconciled.nextMeta?.conductorLabel).toBe('Gray Neutral (#10 AWG)')

    const pigtailReconciled = reconcilePickedPanelMetadata(
      {
        kind: 'wire-neutral',
        circuitNumber: 1,
        wireGauge: '14',
        conductorLabel: 'AFCI Neutral Pigtail',
      },
      sched480Comm,
      1,
    )
    expect(pigtailReconciled.nextMeta?.conductorLabel).toBe('Dual-Function Neutral Pigtail')

    const groundReconciled = reconcilePickedPanelMetadata(
      {
        kind: 'wire-ground',
        circuitNumber: 1,
        wireGauge: '14',
        conductorLabel: 'Bare Copper EGC',
      },
      sched480Comm,
      1,
    )
    expect(groundReconciled.nextMeta?.conductorLabel).toBe('Green Insulated EGC')

    // Verify schedule-view.tsx passes activePanel.width/height/depth to PanelInteriorView
    const schedViewSrc = fs.readFileSync(path.join(rootDir, 'src/ui/schedule-view.tsx'), 'utf8')
    expect(schedViewSrc).toContain('activePanel.width')
    expect(schedViewSrc).toContain('activePanel.height')
    expect(schedViewSrc).toContain('activePanel.depth')

    // Narrow 0.25m panel keeps all neutral & ground gutter wires strictly within steel tub walls (±0.125m)
    const narrowSched = buildPanelSchedule(panelA, [
      { id: 'd1', type: 'electrical:device', panelId: 'p_int', circuitNumber: 1, poles: 1, breakerAmps: 20, wireGauge: '12', loadVa: 1200, gfciProtected: true },
      { id: 'd2', type: 'electrical:device', panelId: 'p_int', circuitNumber: 2, poles: 2, breakerAmps: 200, wireGauge: '4/0', loadVa: 12000 },
    ])
    const narrowGroup = buildWiredPanelInteriorCad({
      schedule: narrowSched,
      width: 0.25,
      height: 0.86,
      depth: 0.14,
      viewMode: 'cover-off',
    })
    narrowGroup.traverse((obj) => {
      const meta = obj.userData as { kind?: string } | undefined
      if (obj instanceof Mesh && (meta?.kind === 'wire-neutral' || meta?.kind === 'wire-ground' || meta?.kind === 'wire-hot')) {
        const b = new Box3().setFromObject(obj)
        expect(b.min.x).toBeGreaterThan(-0.1215)
        expect(b.max.x).toBeLessThan(0.1215)
      }
    })

    // Panel & Transformer geometryKey checks
    const panelDefaults = electricalPanelRenderDefinition.defaults() as ElectricalPanelNode
    const keyClosed200 = electricalPanelRenderDefinition.geometryKey!({ ...panelDefaults, coverRemoved: false, busRatingAmps: 200, mainBreakerAmps: 200 })
    const keyClosed400 = electricalPanelRenderDefinition.geometryKey!({ ...panelDefaults, coverRemoved: false, busRatingAmps: 400, mainBreakerAmps: 400 })
    expect(keyClosed200).toBe(keyClosed400)
    const keyOpen200 = electricalPanelRenderDefinition.geometryKey!({ ...panelDefaults, coverRemoved: true, busRatingAmps: 200, mainBreakerAmps: 200 })
    const keyOpen400 = electricalPanelRenderDefinition.geometryKey!({ ...panelDefaults, coverRemoved: true, busRatingAmps: 400, mainBreakerAmps: 400 })
    expect(keyOpen200).not.toBe(keyOpen400)

    const txDefaults = electricalTransformerRenderDefinition.defaults() as ElectricalTransformerNode
    const txKey45 = electricalTransformerRenderDefinition.geometryKey!({ ...txDefaults, kvaRating: 45 })
    const txKey75 = electricalTransformerRenderDefinition.geometryKey!({ ...txDefaults, kvaRating: 75 })
    expect(txKey45).toBe(txKey75)
  })

  test('ELC-O3, ELC-O4, & ELC-C1..C4: Duplicate conduit-run skip, layered wallOverrides + WeakMap cache, kcmil formatting, and render scripts/README hygiene', () => {
    // 1. ELC-O3: Skip duplicate electrical:conduit-run when an existing conduit run on that level already connects the pair
    const sceneBase: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [6, 0], thickness: 0.14, height: 2.7 },
      w2: { id: 'w2', type: 'wall', parentId: 'lvl_1', start: [6, 0], end: [6, 4], thickness: 0.14, height: 2.7 },
      w3: { id: 'w3', type: 'wall', parentId: 'lvl_1', start: [6, 4], end: [0, 4], thickness: 0.14, height: 2.7 },
      w4: { id: 'w4', type: 'wall', parentId: 'lvl_1', start: [0, 4], end: [0, 0], thickness: 0.14, height: 2.7 },
      z1: { id: 'z1', type: 'zone', parentId: 'lvl_1', name: 'Office', category: 'office', polygon: [[0, 0], [6, 0], [6, 4], [0, 4]] },
      p1: { id: 'p1', type: 'electrical:panel', parentId: 'lvl_1', position: [0.6, 1.52, 0.1], height: 0.92, spaces: 40 },
    }
    const baselinePlan = planNecAutoPopulate(sceneBase, { levelId: 'lvl_1', includeLighting: false })
    expect(baselinePlan.runs.length).toBeGreaterThan(0)
    const firstHomeRun = baselinePlan.runs.find((r) => r.runKind === 'home-run')!
    const sceneWithExistingRun: Record<string, SceneNodeLike> = {
      ...sceneBase,
      existing_hr: {
        id: 'existing_hr',
        type: 'electrical:conduit-run',
        parentId: 'lvl_1',
        panelId: 'p1',
        circuitNumber: firstHomeRun.circuitNumber,
        path: firstHomeRun.path,
        metadata: { runKind: 'home-run', fromNodeId: 'p1' },
      },
    }
    const dedupPlan = planNecAutoPopulate(sceneWithExistingRun, { levelId: 'lvl_1', includeLighting: false })
    expect(dedupPlan.runs.length).toBeLessThan(baselinePlan.runs.length)
    // Every emitted circuit must have a valid home run (0 orphaned circuits), adopting existing_hr's circuitNumber!
    for (const cktInfo of dedupPlan.circuitSummary) {
      expect(cktInfo.homeRunCount).toBe(1)
      const hasPlannedHr = dedupPlan.runs.some(
        (r) => r.runKind === 'home-run' && r.circuitNumber === cktInfo.circuitNumber,
      )
      const hasExistingHr =
        sceneWithExistingRun.existing_hr!.circuitNumber === cktInfo.circuitNumber
      expect(hasPlannedHr || hasExistingHr).toBe(true)
    }

    // Multi-pole existingPanelRuns mark all pole slots (c, c+2, ...) and findNextFreePanelCircuit respects existing runs
    expect(
      findNextFreePanelCircuit(
        { id: 'p1', type: 'electrical:panel', spaces: 4, voltageSystem: '120/240V-1P' },
        [],
        2,
        [
          { id: 'r_odd', type: 'electrical:conduit-run', panelId: 'p1', circuitNumber: 1, voltage: 240 },
          { id: 'r_even', type: 'electrical:conduit-run', panelId: 'p1', circuitNumber: 2, voltage: 240 },
        ],
      ),
    ).toBe(5)
    // If existing_hr's circuit slot is already occupied by another conflicting device, a new circuit is allocated AND emits its own home run (never matching across mismatched circuitNumbers)
    const sceneConflictedHr: Record<string, SceneNodeLike> = {
      ...sceneWithExistingRun,
      other_dev_blocking_ckt: {
        id: 'other_dev_blocking_ckt',
        type: 'electrical:device',
        parentId: 'lvl_1',
        panelId: 'p1',
        circuitNumber: firstHomeRun.circuitNumber,
        poles: 2,
        breakerAmps: 30,
        loadVa: 4500,
        deviceKind: 'dedicated-240v',
        position: [5.5, 0.5, 3.8],
      },
    }
    const nonAdoptedPlan = planNecAutoPopulate(sceneConflictedHr, { levelId: 'lvl_1', includeLighting: false })
    for (const cktInfo of nonAdoptedPlan.circuitSummary) {
      expect(cktInfo.homeRunCount).toBe(1)
      expect(
        nonAdoptedPlan.runs.some(
          (r) => r.runKind === 'home-run' && r.circuitNumber === cktInfo.circuitNumber,
        ),
      ).toBe(true)
    }

    // 2. ELC-O4: Layer bones:framing.wallOverrides followed by structural:assembly.wallOverrides + WeakMap caching
    const framingScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level' },
      bones_1: {
        id: 'bones_1',
        type: 'bones:framing',
        parentId: 'lvl_1',
        studSpacingIn: 16,
        wallOverrides: {
          w_bones_only: 'cmu',
          w_shared: { construction: 'framed', studSpacingIn: 24 },
        },
      },
      struct_1: {
        id: 'struct_1',
        type: 'structural:assembly',
        parentId: 'lvl_1',
        studSpacingIn: 16,
        wallOverrides: {
          w_shared: { construction: 'shear-wall', studSpacingIn: 12 },
        },
      },
    }
    const ctx1 = extractBonesFramingContext(framingScene, 'lvl_1')
    const ctx2 = extractBonesFramingContext(framingScene, 'lvl_1')
    expect(ctx1).toBe(ctx2) // WeakMap hit
    expect(ctx1.wallRules.get('w_bones_only')?.construction).toBe('cmu')
    expect(ctx1.wallRules.get('w_shared')?.spacingIn).toBe(12)
    expect(ctx1.wallRules.get('w_shared')?.isShearWall).toBe(true)
    expect(extractBonesSchematic(framingScene, 'lvl_1')).toBe(
      extractBonesSchematic(framingScene, 'lvl_1'),
    )

    // Stale 120V demand on high-voltage electric water heater is caught and replaced with 240V 2P fallback, and sewage-ejector uses 1440 VA
    const plumbScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.7 },
      w1: { id: 'w1', type: 'wall', parentId: 'lvl_1', start: [0, 0], end: [6, 0], thickness: 0.14, height: 2.7 },
      wh_stale_120: {
        id: 'wh_stale_120',
        type: 'plumbing:equipment',
        equipmentKind: 'water-heater-tank-electric',
        parentId: 'lvl_1',
        position: [2, 0, 0.5],
        electricalDemand: { required: true, voltage: 120, poles: 1, breakerAmps: 15, loadVa: 300 },
      },
      ej_pump: {
        id: 'ej_pump',
        type: 'plumbing:equipment',
        equipmentKind: 'sewage-ejector',
        parentId: 'lvl_1',
        position: [4, 0, 0.5],
      },
    }
    const plumbPlan = planNecAutoPopulate(plumbScene, { levelId: 'lvl_1', includeWiring: false, includeLighting: false })
    expect(plumbPlan.devices.find((d) => d.mepSourceNodeId === 'wh_stale_120')?.poles).toBe(2)
    expect(plumbPlan.devices.find((d) => d.mepSourceNodeId === 'ej_pump')?.loadVa).toBe(1440)

    // 3. ELC-C1: Clean kcmil formatting (never `#300kcmil` or `#300kcmil AWG`) in schedule CSV, takeoff, and audit
    const kcmilScene: Record<string, SceneNodeLike> = {
      lvl_1: { id: 'lvl_1', type: 'level', height: 3.0 },
      p_main: {
        id: 'p_main',
        type: 'electrical:panel',
        parentId: 'lvl_1',
        occupancy: 'commercial',
        voltageSystem: '277/480V-3P',
        busRatingAmps: 600,
        mainBreakerAmps: 600,
        spaces: 42,
      },
      d_fdr: {
        id: 'd_fdr',
        type: 'electrical:device',
        parentId: 'lvl_1',
        panelId: 'p_main',
        circuitNumber: 1,
        poles: 3,
        breakerAmps: 400,
        wireGauge: '300kcmil',
        loadVa: 260000,
        deviceKind: 'vfd',
        position: [4, 1.2, 0.2],
      },
      r_fdr: {
        id: 'r_fdr',
        type: 'electrical:conduit-run',
        parentId: 'lvl_1',
        panelId: 'p_main',
        targetDeviceId: 'd_fdr',
        circuitNumber: 1,
        occupancy: 'commercial',
        racewayType: 'emt',
        tradeSize: '1"',
        wireGauge: '300kcmil',
        currentCarryingCount: 3,
        totalConductorCount: 4,
        loadAmps: 350,
        voltage: 480,
        phases: 3,
        path: [
          [0, 2.5, 0],
          [4, 2.5, 0],
          [4, 1.2, 0.2],
        ],
      },
    }
    const kSched = buildPanelSchedule(kcmilScene.p_main!, [kcmilScene.d_fdr!], [kcmilScene.r_fdr!])
    const kCsv = formatPanelScheduleCsv(kSched)
    expect(kCsv).toContain('300kcmil')
    expect(kCsv).not.toContain('#300kcmil')

    const kTakeoff = buildElectricalTakeoff(kcmilScene)
    expect(Object.keys(kTakeoff.wireByGauge)).toContain('THHN CU 300kcmil')
    expect(Object.keys(kTakeoff.wireByGauge).some((k) => k.includes('#300kcmil') || k.includes('kcmil AWG'))).toBe(false)

    const kAudit = auditSceneElectrical(kcmilScene)
    const kTexts = kAudit.findings.map((f) => `${f.title} ${f.message} ${f.suggestedFix ?? ''}`).join(' ')
    expect(kTexts).toContain('300kcmil')
    expect(kTexts).not.toContain('#300kcmil')
    expect(kTexts).not.toContain('kcmil AWG')

    // 4. ELC-C3 & ELC-C4: Render scripts honor CHROME_BIN + CHROME_ANGLE ?? 'gl-egl' + try/finally, and README omits non-existent Material Tax (%)
    for (const rel of [
      'scripts/render-cad-thumbnails.ts',
      'scripts/render-panel-interior-closeup.ts',
      'scripts/render-social-preview.ts',
      'scripts/render-walkthrough-video.ts',
    ]) {
      const s = fs.readFileSync(path.join(rootDir, rel), 'utf8')
      expect(s).toContain('CHROME_BIN')
      expect(s).toContain('CHROME_ANGLE')
      expect(s).toContain('gl-egl')
      expect(s).toContain('finally')
    }
    const readmeSrc = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8')
    const socialSrc = fs.readFileSync(path.join(rootDir, 'scripts/render-social-preview.ts'), 'utf8')
    expect(readmeSrc).not.toContain('Material Tax (%)')
    expect(readmeSrc).toContain('161/161')
    expect(socialSrc).toContain('161/161')

    // Phase 4 Minor Polish: crawlspace kcmil/AWG formatting via formatWireGauge, Object.hasOwn in minimumConduitSize, and .gitignore hygiene
    expect(
      minimumConduitSize({
        conduitType: 'toString' as never,
        conductors: [{ gauge: '12', count: 3 }],
      }),
    ).toBeNull()
    const crawlKcmil = routeElectricalRun(
      [0.5, 0.4, 0.1],
      [5.5, 0.4, 0.1],
      [
        {
          id: 'obs_wall_block',
          nodeId: 'beam_wall_block',
          nodeType: 'structural:beam',
          trade: 'structural',
          priorityRank: 1,
          box: { min: [2.5, 0.0, -0.5], max: [3.5, 2.8, 1.0] },
          requiredClearanceM: 0.05,
          label: 'Full-Height Blocking Wall',
        },
      ],
      {
        racewayType: 'mc',
        wireGauge: '300kcmil',
        cavities: { hasAttic: false, atticY: 2.9, hasCrawlSpace: true, crawlSpaceY: -0.45, crawlSpaceWet: false },
      },
    )
    if (crawlKcmil.necNotes.some((n) => n.includes('334.15(C)'))) {
      expect(crawlKcmil.necNotes.join(' ')).toContain('300kcmil')
      expect(crawlKcmil.necNotes.join(' ')).not.toContain('#300kcmil')
    }

    const gitignoreSrc = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8')
    expect(gitignoreSrc).toContain('.agent/')
    expect(gitignoreSrc).toContain('GEMINI_INFLIGHT.md')
    expect(gitignoreSrc).toContain('*task.md')
    expect(gitignoreSrc).toContain('*.db*')

    // Unused-import check: calculateSceneLoad with unrated 9600 VA range device yields 8000 VA demanded
    const sceneLoadRes = calculateSceneLoad({
      lvl_1: { id: 'lvl_1', type: 'level', height: 2.7 },
      z1: { id: 'z1', type: 'zone', parentId: 'lvl_1', name: 'Kitchen', category: 'kitchen', polygon: [[0, 0], [10, 0], [10, 10], [0, 10]] },
      p1: { id: 'p1', type: 'electrical:panel', parentId: 'lvl_1', occupancy: 'residential' },
      d_rng: {
        id: 'd_rng',
        type: 'electrical:device',
        parentId: 'lvl_1',
        panelId: 'p1',
        name: 'Electric Range (240V 50A)',
        deviceKind: 'dedicated-240v',
        poles: 2,
        breakerAmps: 50,
        loadVa: 9600,
      },
    })
    expect('applianceDetails' in sceneLoadRes ? sceneLoadRes.applianceDetails[0]?.demandedVa : 0).toBe(8000)
  })
})
