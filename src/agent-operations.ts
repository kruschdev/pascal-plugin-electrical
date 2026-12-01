/**
 * Pure Agent Operations (`@kruschdev/pascal-plugin-electrical/agent-operations`).
 * Runs identically in Pascal's MCP server, detached scene runtime, or live editor tab
 * in a single undo step (`DECISIONS.md` E-016 & E-018).
 */

import type { AnyNode } from '@pascal-app/core'
import type { AgentContext, AgentOperations, SceneNodes } from '@pascal-app/core/agent-operations'
import { refuse } from '@pascal-app/core/agent-tools'
import { auditSceneElectrical } from './nec/audit'
import {
  type BonesIngestionMode,
  planDeviceAutoConnection,
  planNecAutoPopulate,
  type ProtectionMode,
} from './nec/autopopulate'
import { calculateSceneLoad, type SceneNodeLike } from './nec/load-calc'
import {
  buildElectricalTakeoff,
  buildPanelSchedule,
  formatPanelScheduleCsv,
} from './nec/panel-schedule'
import { formatElectricalBomCsv } from './nec/pricing'
import {
  belongsToLevel,
  extractRoutingCavities,
  extractRoutingWalls,
  extractTradeObstacles,
  resolveLevelHeightM,
  resolveNodeLevelId,
  routeElectricalRun,
  type Vec3,
} from './nec/routing'
import {
  calculateConduitFill,
  calculateTransformerSizing,
  calculateVoltageDrop,
  recommendWireGauge,
} from './nec/sizing'
import {
  CONDUIT_OUTER_DIAMETER_M,
  type ConduitTradeSize,
  METERS_TO_FEET,
  type OccupancyType,
  type RacewayType,
  type VoltageSystem,
  WIRE_GAUGE_ORDER,
  type WireGauge,
  clampToBranchWireGauge,
  getVoltageLineToLine,
  getVoltageLineToNeutral,
  isThreePhaseSystem,
  isZeroYokeDeviceKind,
} from './nec/tables'

function largerWireGauge(a: WireGauge, b: WireGauge): WireGauge {
  return WIRE_GAUGE_ORDER.indexOf(a) >= WIRE_GAUGE_ORDER.indexOf(b) ? a : b
}

function asRecord(nodes: SceneNodes): Readonly<Record<string, SceneNodeLike>> {
  return nodes as unknown as Readonly<Record<string, SceneNodeLike>>
}

function resolveLevelId(nodes: SceneNodes, requested: string | undefined, ctx: AgentContext): string | null {
  if (requested !== undefined) {
    const requestedNode = nodes[requested]
    if (!requestedNode || (requestedNode as { type?: string }).type !== 'level') {
      refuse('level_not_found', `Level "${requested}" does not exist in the scene.`)
    }
    return requested
  }
  if (
    ctx.activeLevelId &&
    (nodes[ctx.activeLevelId] as { type?: string } | undefined)?.type === 'level'
  ) {
    return ctx.activeLevelId
  }
  for (const n of Object.values(nodes)) {
    if ((n as { type?: string }).type === 'level') return (n as { id: string }).id
  }
  return null
}

function deterministicId(prefix: string, nodes: SceneNodes): string {
  let idx = 1
  while (nodes[`${prefix}_${idx}`]) idx += 1
  return `${prefix}_${idx}`
}

export type ElectricalOpChanges = {
  create?: Array<{ node: AnyNode; parentId?: string }>
  update?: Array<{ id: string; data: Partial<AnyNode> }>
  delete?: string[]
}

export type ElectricalOpOutcome<TResult extends Record<string, unknown>> = {
  result: TResult
  changes?: ElectricalOpChanges
}

export const electricalAgentOperations = {
  electrical_place_panel: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      name?: string
      position: [number, number, number]
      rotation?: number
      occupancy?: OccupancyType
      voltageSystem?: VoltageSystem
      busRatingAmps?: number
      mainBreakerAmps?: number
      mainType?: 'main-breaker' | 'mlo'
      spaces?: number
      solarBackfeedAmps?: number
    },
    context: AgentContext,
  ) => {
    const parentId = resolveLevelId(nodes, input.levelId, context)
    const id = deterministicId('elecpanel', nodes)
    const occupancy: OccupancyType = input.occupancy ?? 'residential'
    const voltageSystem: VoltageSystem =
      input.voltageSystem ?? (occupancy === 'commercial' ? '120/208V-3P' : '120/240V-1P')
    const busRatingAmps = input.busRatingAmps ?? 200
    const mainBreakerAmps = input.mainBreakerAmps ?? busRatingAmps

    const node = {
      object: 'node',
      id,
      type: 'electrical:panel',
      name: input.name ?? 'MDP-1',
      parentId,
      visible: true,
      metadata: {},
      position: input.position,
      rotation: input.rotation ?? 0,
      occupancy,
      voltageSystem,
      busRatingAmps,
      mainBreakerAmps,
      mainType: input.mainType ?? 'main-breaker',
      spaces: input.spaces ?? (occupancy === 'commercial' ? 42 : 40),
      nemaRating: 'NEMA-1',
      condition110_26: 2,
      solarBackfeedAmps: input.solarBackfeedAmps ?? 0,
      showClearanceZone: true,
      coverRemoved: false,
      width: occupancy === 'commercial' ? 0.51 : 0.38,
      depth: 0.14,
      height: occupancy === 'commercial' ? 1.2 : 0.92,
    } as unknown as AnyNode

    return {
      result: {
        panelId: id,
        name: input.name ?? 'MDP-1',
        occupancy,
        voltageSystem,
        busRatingAmps,
        levelId: parentId,
      },
      changes: { create: [{ node, parentId: parentId ?? undefined }] } as ElectricalOpChanges,
    }
  },

  electrical_place_transformer: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      name?: string
      position: [number, number, number]
      rotation?: number
      kvaRating?: number
      primaryVoltage?: number
      secondaryVoltage?: number
      fedFromPanelId?: string
      nemaRating?: 'NEMA-1' | 'NEMA-2' | 'NEMA-3R'
      showClearanceZone?: boolean
    },
    context: AgentContext,
  ) => {
    const parentId = resolveLevelId(nodes, input.levelId, context)
    if (input.fedFromPanelId) {
      const fedFromPanel = nodes[input.fedFromPanelId]
      if (!fedFromPanel || (fedFromPanel as { type?: string }).type !== 'electrical:panel') {
        refuse('panel_not_found', `Electrical panel "${input.fedFromPanelId}" does not exist in the scene.`)
      }
    }
    const id = deterministicId('electx', nodes)
    const kvaRating = input.kvaRating ?? 75
    const primaryVoltage = input.primaryVoltage ?? 480
    const secondaryVoltage = input.secondaryVoltage ?? 208
    const sizing = calculateTransformerSizing(kvaRating, primaryVoltage, secondaryVoltage)
    const name = input.name ?? `TX-1 (${kvaRating} kVA)`

    const node = {
      object: 'node',
      id,
      type: 'electrical:transformer',
      name,
      parentId,
      visible: true,
      metadata: {},
      position: input.position,
      rotation: input.rotation ?? 0,
      kvaRating,
      primaryVoltage,
      secondaryVoltage,
      fedFromPanelId: input.fedFromPanelId,
      impedancePct: 4.5,
      nemaRating: input.nemaRating ?? 'NEMA-2',
      showClearanceZone: input.showClearanceZone ?? true,
      width: 0.76,
      depth: 0.64,
      height: 0.95,
    } as unknown as AnyNode

    return {
      result: {
        transformerId: id,
        name,
        levelId: parentId,
        ...sizing,
      },
      changes: { create: [{ node, parentId: parentId ?? undefined }] } as ElectricalOpChanges,
    }
  },

  electrical_place_device: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      name?: string
      position: [number, number, number]
      rotation?: number
      deviceKind?: string
      occupancy?: OccupancyType
      panelId?: string
      circuitNumber?: number
      poles?: 1 | 2 | 3
      breakerAmps?: number
      loadVa?: number
      continuous?: boolean
      gfciProtected?: boolean
      afciProtected?: boolean
      autoWire?: boolean
      boxType?: string
      wireGauge?: string
      conductorCount?: number
      roomName?: string
      mepSourceNodeId?: string
      furnishingSourceId?: string
    },
    context: AgentContext,
  ) => {
    const record = asRecord(nodes)
    const parentId = resolveLevelId(nodes, input.levelId, context)
    if (input.panelId) {
      const panelNode = record[input.panelId]
      if (!panelNode || panelNode.type !== 'electrical:panel') {
        refuse('panel_not_found', `Electrical panel "${input.panelId}" does not exist in the scene.`)
      }
    }
    const id = deterministicId('elecdev', nodes)
    const deviceKind = input.deviceKind ?? 'duplex'
    const occupancy: OccupancyType = input.occupancy ?? 'residential'
    const name = input.name ?? deviceKind
    const defaultBreakerForKind =
      deviceKind === 'smoke-co' ||
      deviceKind === 'luminaire' ||
      deviceKind === 'switch-1p' ||
      deviceKind === 'switch-3way' ||
      deviceKind === 'dimmer' ||
      deviceKind === 'ceiling-fan' ||
      deviceKind === 'under-cabinet-led'
        ? occupancy === 'commercial'
          ? 20
          : 15
        : 20
    const defaultLoadVaForKind =
      deviceKind === 'smoke-co'
        ? 25
        : deviceKind === 'switch-1p' || deviceKind === 'switch-3way' || deviceKind === 'dimmer' || deviceKind === 'junction-box'
          ? 0
          : deviceKind === 'luminaire'
            ? occupancy === 'commercial'
              ? 120
              : 60
            : deviceKind === 'ceiling-fan'
              ? 120
              : 180
    const initialBreakerAmps = input.breakerAmps ?? defaultBreakerForKind
    const poles: 1 | 2 | 3 = input.poles ?? 1
    const loadVa = input.loadVa ?? defaultLoadVaForKind
    const defaultAfciForKind =
      deviceKind === 'afci' || (occupancy === 'residential' && deviceKind === 'smoke-co')
    const continuous = input.continuous ?? false
    const targetPanelNode = input.panelId ? record[input.panelId] : undefined
    const targetVoltageSystem: VoltageSystem =
      targetPanelNode?.voltageSystem === '120/208V-3P' ||
      targetPanelNode?.voltageSystem === '277/480V-3P' ||
      targetPanelNode?.voltageSystem === '120/240V-1P'
        ? targetPanelNode.voltageSystem
        : occupancy === 'commercial'
          ? '120/208V-3P'
          : '120/240V-1P'
    const nominalVoltage =
      poles === 1
        ? getVoltageLineToNeutral(targetVoltageSystem)
        : getVoltageLineToLine(targetVoltageSystem)
    const actualLoadAmps =
      poles === 3 ? loadVa / (nominalVoltage * Math.sqrt(3)) : loadVa / nominalVoltage
    const autoWireGauge: WireGauge = recommendWireGauge({
      material: 'cu',
      insulationRating: '90C',
      racewayType: occupancy === 'commercial' ? 'emt' : 'nm-b',
      ambientTempC: 30,
      currentCarryingCount: poles === 3 ? 3 : 2,
      loadAmps: Math.max(1, Math.round(Math.max(initialBreakerAmps * 0.8, actualLoadAmps) * 100) / 100),
      continuousLoad: continuous,
      breakerAmps: initialBreakerAmps,
    })
    const isZeroYoke = isZeroYokeDeviceKind(deviceKind)
    const autoBoxType = (
      deviceKind === 'junction-box'
        ? '4-sq-2.125'
        : deviceKind === 'ceiling-fan' || deviceKind === 'smoke-co' || deviceKind === 'luminaire'
          ? '4-oct-2.125'
          : initialBreakerAmps >= 40
            ? '4-11-16-2.125'
            : initialBreakerAmps >= 30
              ? '4-sq-2.125'
              : deviceKind === 'gfci' || deviceKind === 'usb-duplex' || deviceKind === 'weatherproof-gfci'
                ? 'single-gang-deep'
                : 'single-gang-standard'
    ) as import('./nec/tables').BoxType
    const initialConductorCount =
      input.conductorCount ?? (poles === 3 ? 3 : initialBreakerAmps >= 30 ? 3 : 4)

    const shouldAutoWire = input.autoWire !== false
    const autoConn = planDeviceAutoConnection(
      record,
      {
        id,
        name,
        position: input.position,
        rotation: input.rotation ?? 0,
        deviceKind,
        occupancy,
        panelId: input.panelId,
        circuitNumber: input.circuitNumber,
        poles,
        breakerAmps: initialBreakerAmps,
        loadVa,
        continuous,
        gfciProtected: input.gfciProtected,
        afciProtected: input.afciProtected,
        boxType: (input.boxType ?? autoBoxType) as import('./nec/tables').BoxType,
        wireGauge: clampToBranchWireGauge(input.wireGauge ?? autoWireGauge),
        conductorCount: initialConductorCount,
        mepSourceNodeId: input.mepSourceNodeId,
        furnishingSourceId: input.furnishingSourceId,
      },
      { levelId: parentId, autoWire: shouldAutoWire },
    )

    const finalPanelId = shouldAutoWire ? (autoConn.panelId ?? input.panelId) : input.panelId
    const finalCircuitNumber = shouldAutoWire
      ? (autoConn.circuitNumber ?? input.circuitNumber ?? 1)
      : (input.circuitNumber ?? 1)
    const finalBreakerAmps = input.breakerAmps ?? autoConn.breakerAmps ?? initialBreakerAmps
    const finalWireGauge = clampToBranchWireGauge(
      input.wireGauge ?? autoConn.wireGauge ?? autoWireGauge,
    )
    const finalBoxType = input.boxType ?? autoConn.boxType ?? autoBoxType
    const finalConductorCount = input.conductorCount ?? autoConn.conductorCount ?? initialConductorCount
    const finalGfciProtected =
      input.gfciProtected ??
      autoConn.gfciProtected ??
      (deviceKind === 'gfci' || deviceKind === 'weatherproof-gfci')
    const finalAfciProtected = input.afciProtected ?? autoConn.afciProtected ?? defaultAfciForKind
    const finalRoomName = input.roomName ?? autoConn.roomName ?? null

    const node = {
      object: 'node',
      id,
      type: 'electrical:device',
      name,
      parentId,
      visible: true,
      metadata: {
        ...(finalRoomName ? { roomName: finalRoomName } : {}),
        ...(input.mepSourceNodeId ? { mepSourceNodeId: input.mepSourceNodeId } : {}),
        ...(input.furnishingSourceId ? { furnishingSourceId: input.furnishingSourceId } : {}),
      },
      position: input.position,
      rotation: input.rotation ?? 0,
      deviceKind,
      occupancy,
      panelId: finalPanelId,
      circuitNumber: finalCircuitNumber,
      poles,
      breakerAmps: finalBreakerAmps,
      loadVa,
      continuous,
      isMotor: deviceKind === 'motor-load' || deviceKind === 'vfd',
      gfciProtected: finalGfciProtected,
      afciProtected: finalAfciProtected,
      boxType: finalBoxType,
      wireGauge: finalWireGauge,
      conductorCount: finalConductorCount,
      clampCount: 1,
      yokeCount: isZeroYoke ? 0 : 1,
    } as unknown as AnyNode

    const creates: Array<{ node: AnyNode; parentId?: string }> = [
      { node, parentId: parentId ?? undefined },
    ]
    let createdRunId: string | null = null
    if (shouldAutoWire && autoConn.run) {
      createdRunId = deterministicId('eleccond', nodes)
      const r = autoConn.run
      const runNode = {
        object: 'node',
        id: createdRunId,
        type: 'electrical:conduit-run',
        name: r.name,
        parentId,
        visible: true,
        metadata: {
          runKind: r.runKind,
          fromNodeId: r.fromNodeId,
          avoidedObstaclesCount: r.avoidedObstaclesCount,
          ...(r.routingMode ? { routingMode: r.routingMode } : {}),
          ...(r.necNotes ? { necNotes: r.necNotes } : {}),
          ...(typeof r.preferredChaseY === 'number' ? { preferredChaseY: r.preferredChaseY } : {}),
          ...(typeof r.laneOffsetLateralM === 'number' ? { laneOffsetLateralM: r.laneOffsetLateralM } : {}),
          ...(typeof r.atticY === 'number' ? { atticY: r.atticY } : {}),
          ...(typeof r.crawlSpaceY === 'number' ? { crawlSpaceY: r.crawlSpaceY } : {}),
          ...(r.wallPlacement ? { wallPlacement: r.wallPlacement } : {}),
        },
        path: r.path,
        occupancy: r.occupancy,
        racewayType: r.racewayType,
        tradeSize: r.tradeSize,
        conductorMaterial: 'cu',
        insulationRating: '90C',
        wireGauge: r.wireGauge,
        currentCarryingCount: r.currentCarryingCount,
        totalConductorCount: r.totalConductorCount,
        ambientTempC: 30,
        rooftopExposed: false,
        inPlenum: false,
        panelId: r.panelId,
        targetDeviceId: id,
        circuitNumber: r.circuitNumber,
        loadAmps: r.loadAmps,
        continuous: r.continuous,
        voltage: r.voltage,
        phases: r.phases,
      } as unknown as AnyNode
      creates.push({ node: runNode, parentId: parentId ?? undefined })
    }

    const updates =
      shouldAutoWire && autoConn.anchorDevicePatch
        ? [
            {
              id: autoConn.anchorDevicePatch.id,
              data: autoConn.anchorDevicePatch.patch as unknown as Partial<AnyNode>,
            },
          ]
        : undefined

    return {
      result: {
        deviceId: id,
        deviceKind,
        panelId: finalPanelId ?? null,
        circuitNumber: finalCircuitNumber,
        levelId: parentId,
        connectionMode: shouldAutoWire ? autoConn.mode : 'none',
        conduitRunId: createdRunId,
        connectedFromNodeId: shouldAutoWire ? autoConn.connectedFromNodeId : null,
        connectedFromName: shouldAutoWire ? autoConn.connectedFromName : null,
        roomName: finalRoomName,
      },
      changes: {
        create: creates,
        ...(updates ? { update: updates } : {}),
      } as ElectricalOpChanges,
    }
  },

  electrical_route_circuit: (
    nodes: SceneNodes,
    input: {
      panelId: string
      targetDeviceId: string
      name?: string
      occupancy?: OccupancyType
      racewayType?: RacewayType
      tradeSize?: ConduitTradeSize
      wireGauge?: WireGauge
      preferredChaseY?: number
      clearanceM?: number
      wallPlacement?: 'in-wall' | 'surface'
      routingStrategy?: 'auto' | 'wall-only'
    },
    context: AgentContext,
  ) => {
    const record = asRecord(nodes)
    const panel = record[input.panelId]
    if (!panel || panel.type !== 'electrical:panel') {
      refuse('panel_not_found', `Electrical panel "${input.panelId}" was not found.`)
    }
    const device = record[input.targetDeviceId]
    if (!device || device.type !== 'electrical:device') {
      refuse('device_not_found', `Electrical device "${input.targetDeviceId}" was not found.`)
    }

    const panelPos = (panel.position as Vec3) ?? [0, 1.52, 0]
    const panelHeight = typeof panel.height === 'number' ? panel.height : 0.92
    const startPt: Vec3 = [panelPos[0], panelPos[1] + panelHeight / 2, panelPos[2]]
    const endPt: Vec3 = (device.position as Vec3) ?? [2, 0.38, 0]

    const parentId =
      resolveNodeLevelId(record, device) ??
      resolveNodeLevelId(record, panel) ??
      resolveLevelId(nodes, undefined, context)
    const occupancy: OccupancyType =
      input.occupancy ?? (panel.occupancy === 'commercial' ? 'commercial' : 'residential')
    const racewayType: RacewayType =
      input.racewayType ?? (occupancy === 'commercial' ? 'emt' : 'nm-b')
    const allObstacles = extractTradeObstacles(record, parentId)
    const selfMepIds = new Set<string>()
    for (const endNode of [panel, device]) {
      const meta =
        endNode.metadata && typeof endNode.metadata === 'object'
          ? (endNode.metadata as Record<string, unknown>)
          : undefined
      if (typeof meta?.mepSourceNodeId === 'string' && meta.mepSourceNodeId.length > 0) {
        selfMepIds.add(meta.mepSourceNodeId)
      }
      if (typeof meta?.furnishingSourceId === 'string' && meta.furnishingSourceId.length > 0) {
        selfMepIds.add(meta.furnishingSourceId)
      }
    }
    const obstacles =
      selfMepIds.size > 0
        ? allObstacles.filter((o) => !selfMepIds.has(o.nodeId))
        : allObstacles
    const walls = extractRoutingWalls(record, parentId)
    const cavities = extractRoutingCavities(record, parentId)
    const levelHeight = resolveLevelHeightM(record, parentId)
    const defaultChaseY = Math.round(Math.min(2.55, levelHeight - 0.06) * 1000) / 1000
    const routeChaseY = input.preferredChaseY ?? defaultChaseY
    const routeWallPlacement = input.wallPlacement ?? 'in-wall'
    const radiusForTradeSize = (ts: ConduitTradeSize): number =>
      Math.max(0.015, (CONDUIT_OUTER_DIAMETER_M[ts] ?? 0.03) / 2)
    const initialTradeSize: ConduitTradeSize = input.tradeSize ?? '3/4"'
    const initialConduitRadiusM = radiusForTradeSize(initialTradeSize)
    let route = routeElectricalRun(startPt, endPt, obstacles, {
      preferredChaseY: routeChaseY,
      clearanceM: input.clearanceM ?? 0.05,
      conduitRadiusM: initialConduitRadiusM,
      walls,
      wallPlacement: routeWallPlacement,
      racewayType,
      wireGauge: input.wireGauge,
      cavities,
      routingStrategy: input.routingStrategy ?? 'auto',
    })

    const voltageSystem: VoltageSystem =
      panel.voltageSystem === '120/208V-3P' || panel.voltageSystem === '277/480V-3P'
        ? panel.voltageSystem
        : '120/240V-1P'
    const poles: 1 | 2 | 3 = device.poles === 3 ? 3 : device.poles === 2 ? 2 : 1
    const phases: 1 | 3 = poles === 3 && isThreePhaseSystem(voltageSystem) ? 3 : 1
    const voltage =
      poles === 1 ? getVoltageLineToNeutral(voltageSystem) : getVoltageLineToLine(voltageSystem)
    const loadVa = typeof device.loadVa === 'number' ? device.loadVa : 180
    const loadAmps =
      Math.round(
        (phases === 3 ? loadVa / (voltage * Math.sqrt(3)) : loadVa / voltage) * 100,
      ) / 100
    const breakerAmps = typeof device.breakerAmps === 'number' ? device.breakerAmps : 20
    const continuousLoad = device.continuous === true
    const ccc = poles === 3 ? 3 : 2
    const totalConductors = poles === 3 ? 4 : 3

    let wireGauge: WireGauge
    if (input.wireGauge) {
      wireGauge = input.wireGauge
    } else {
      const ampGauge = recommendWireGauge({
        material: 'cu',
        insulationRating: '90C',
        racewayType,
        ambientTempC: 30,
        currentCarryingCount: ccc,
        loadAmps: Math.max(1, loadAmps),
        continuousLoad,
        breakerAmps,
      })
      const vdCheck = calculateVoltageDrop({
        wireGauge: ampGauge,
        material: 'cu',
        loadAmps: Math.max(0, loadAmps),
        oneWayLengthFt: route.routedLengthFt,
        voltage,
        phases,
        maxDropPct: 3.0,
      })
      wireGauge = largerWireGauge(ampGauge, vdCheck.recommendedGauge)
    }

    let tradeSize: ConduitTradeSize = initialTradeSize
    if (
      !input.tradeSize &&
      (racewayType === 'emt' || racewayType === 'pvc-40' || racewayType === 'rmc')
    ) {
      const lengthIn = route.routedLengthM * METERS_TO_FEET * 12
      const fill = calculateConduitFill({
        conduitType: racewayType,
        tradeSize: '3/4"',
        conductors: [{ gauge: wireGauge, count: totalConductors }],
        lengthInches: lengthIn > 0 ? lengthIn : undefined,
      })
      if (!fill.compliant) {
        tradeSize = fill.recommendedTradeSize
      }
    }

    let currentConduitRadiusM = initialConduitRadiusM
    let finalConduitRadiusM = radiusForTradeSize(tradeSize)
    if (finalConduitRadiusM > currentConduitRadiusM) {
      const prevLengthIn = route.routedLengthM * METERS_TO_FEET * 12
      const prevWireGauge = wireGauge
      route = routeElectricalRun(startPt, endPt, obstacles, {
        preferredChaseY: routeChaseY,
        clearanceM: input.clearanceM ?? 0.05,
        conduitRadiusM: finalConduitRadiusM,
        walls,
        wallPlacement: routeWallPlacement,
        racewayType,
        wireGauge,
        cavities,
        routingStrategy: input.routingStrategy ?? 'auto',
      })
      currentConduitRadiusM = finalConduitRadiusM
      if (!input.wireGauge) {
        const vdRecheck = calculateVoltageDrop({
          wireGauge,
          material: 'cu',
          loadAmps: Math.max(0, loadAmps),
          oneWayLengthFt: route.routedLengthFt,
          voltage,
          phases,
          maxDropPct: 3.0,
        })
        wireGauge = largerWireGauge(wireGauge, vdRecheck.recommendedGauge)
      }
      const nextLengthIn = route.routedLengthM * METERS_TO_FEET * 12
      const crossedNippleThreshold = (prevLengthIn <= 24) !== (nextLengthIn <= 24)
      if (
        !input.tradeSize &&
        (wireGauge !== prevWireGauge || crossedNippleThreshold) &&
        (racewayType === 'emt' || racewayType === 'pvc-40' || racewayType === 'rmc')
      ) {
        const fillRecheck = calculateConduitFill({
          conduitType: racewayType,
          tradeSize: '3/4"',
          conductors: [{ gauge: wireGauge, count: totalConductors }],
          lengthInches: nextLengthIn > 0 ? nextLengthIn : undefined,
        })
        tradeSize = fillRecheck.compliant ? '3/4"' : fillRecheck.recommendedTradeSize
        finalConduitRadiusM = radiusForTradeSize(tradeSize)
        if (finalConduitRadiusM > currentConduitRadiusM) {
          route = routeElectricalRun(startPt, endPt, obstacles, {
            preferredChaseY: routeChaseY,
            clearanceM: input.clearanceM ?? 0.05,
            conduitRadiusM: finalConduitRadiusM,
            walls,
            wallPlacement: routeWallPlacement,
            racewayType,
            wireGauge,
            cavities,
            routingStrategy: input.routingStrategy ?? 'auto',
          })
        }
      }
    }

    const vd = calculateVoltageDrop({
      wireGauge,
      loadAmps: Math.max(0, loadAmps),
      oneWayLengthFt: route.routedLengthFt,
      voltage,
      phases,
    })

    const id = deterministicId('eleccond', nodes)
    const ckt = typeof device.circuitNumber === 'number' ? device.circuitNumber : 1
    const runName = input.name ?? `CKT-${ckt} (${device.name ?? device.id})`

    const node = {
      object: 'node',
      id,
      type: 'electrical:conduit-run',
      name: runName,
      parentId,
      visible: true,
      metadata: {
        runKind: 'home-run',
        fromNodeId: panel.id,
        avoidedObstaclesCount: route.avoidedObstacles.length,
        avoidedObstacles: route.avoidedObstacles,
        totalBendDegrees: route.totalBendDegrees,
        routingMode: route.routingMode,
        necNotes: route.necNotes,
        preferredChaseY: routeChaseY,
        wallPlacement: routeWallPlacement,
        atticY: cavities.atticY,
        crawlSpaceY: cavities.crawlSpaceY,
      },
      path: route.path,
      occupancy,
      racewayType,
      tradeSize,
      conductorMaterial: 'cu',
      insulationRating: '90C',
      wireGauge,
      currentCarryingCount: ccc,
      totalConductorCount: totalConductors,
      ambientTempC: 30,
      rooftopExposed: false,
      inPlenum: false,
      panelId: panel.id,
      targetDeviceId: device.id,
      circuitNumber: ckt,
      loadAmps: Math.max(0, loadAmps),
      continuous: continuousLoad,
      voltage,
      phases,
    } as unknown as AnyNode

    return {
      result: {
        conduitRunId: id,
        name: runName,
        wireGauge,
        tradeSize,
        routedLengthM: route.routedLengthM,
        routedLengthFt: route.routedLengthFt,
        detourAddedM: route.detourAddedM,
        totalBendDegrees: route.totalBendDegrees,
        exceedsMaxBends: route.exceedsMaxBends,
        recommendedPullBoxAt: route.recommendedPullBoxAt,
        avoidedObstacles: route.avoidedObstacles,
        remainingClashes: route.remainingClashes,
        routingMode: route.routingMode,
        necNotes: route.necNotes,
        voltageDropPct: vd.voltageDropPct,
        voltageDropCompliant: vd.compliant,
      },
      changes: { create: [{ node, parentId: parentId ?? undefined }] } as ElectricalOpChanges,
    }
  },

  electrical_calculate_load: (
    nodes: SceneNodes,
    input: {
      occupancy?: OccupancyType
      residentialMethod?: 'standard' | 'optional'
      commercialBuildingType?:
        | 'office'
        | 'retail'
        | 'warehouse'
        | 'restaurant'
        | 'school'
        | 'healthcare'
        | 'industrial'
        | 'garage'
      voltageSystem?: VoltageSystem
      fallbackSquareFootage?: number
      conductorMaterial?: 'cu' | 'al'
    },
  ) => {
    const calc = calculateSceneLoad(asRecord(nodes), input)
    return { result: calc as unknown as Record<string, unknown> }
  },

  electrical_audit_nec: (nodes: SceneNodes) => {
    const report = auditSceneElectrical(asRecord(nodes))
    return { result: report as unknown as Record<string, unknown> }
  },

  electrical_generate_schedule: (
    nodes: SceneNodes,
    input: {
      panelId?: string
      laborRatePerHourUsd?: number
      materialMarkupPct?: number
    },
  ) => {
    const record = asRecord(nodes)
    const all = Object.values(record)
    const panels = all.filter(
      (n) => n.type === 'electrical:panel' && (!input.panelId || n.id === input.panelId),
    )
    if (input.panelId && panels.length === 0) {
      refuse('panel_not_found', `Electrical panel "${input.panelId}" was not found.`)
    }
    const devices = all.filter((n) => n.type === 'electrical:device')
    const runs = all.filter((n) => n.type === 'electrical:conduit-run')
    const schedules = panels.map((p) => {
      const s = buildPanelSchedule(p, devices, runs)
      return { ...s, csv: formatPanelScheduleCsv(s) }
    })
    let takeoffRecord: Readonly<Record<string, SceneNodeLike>> = record
    if (input.panelId) {
      const scoped: Record<string, SceneNodeLike> = {}
      for (const p of panels) scoped[p.id] = p
      for (const d of devices) {
        if (d.panelId === input.panelId) scoped[d.id] = d
      }
      for (const r of runs) {
        if (r.panelId === input.panelId) scoped[r.id] = r
      }
      for (const n of all) {
        if (n.type === 'electrical:transformer' && n.fedFromPanelId === input.panelId) {
          scoped[n.id] = n
        }
      }
      takeoffRecord = scoped
    }
    const takeoff = buildElectricalTakeoff(takeoffRecord, {
      laborRatePerHourUsd: input.laborRatePerHourUsd,
      materialMarkupPct: input.materialMarkupPct,
    })
    return {
      result: {
        panelCount: schedules.length,
        schedules,
        takeoff,
        takeoffCsv: formatElectricalBomCsv(takeoff.pricing),
      },
    }
  },

  electrical_autopopulate_nec: (
    nodes: SceneNodes,
    input: {
      levelId?: string
      occupancy?: OccupancyType
      protectionMode?: ProtectionMode
      racewayType?: RacewayType
      preferredChaseY?: number
      includeLighting?: boolean
      includeSmokeAlarms?: boolean
      includeWiring?: boolean
      routingStrategy?: 'auto' | 'wall-only'
      bonesMode?: BonesIngestionMode
      clearExisting?: boolean
    },
    context: AgentContext,
  ) => {
    const parentId = resolveLevelId(nodes, input.levelId, context)
    const origRecord = asRecord(nodes)
    const deleteIds: string[] = []
    const workingNodes: Record<string, SceneNodeLike> = { ...origRecord }
    const CLEARABLE_ELECTRICAL_TYPES = new Set([
      'electrical:conduit-run',
      'electrical:device',
      'electrical:panel',
      'electrical:circuit',
      'electrical:transformer',
      'electrical:busway',
    ])
    if (input.clearExisting === true) {
      // Preserve panels that are still referenced by devices, runs, or transformers on other levels
      const crossLevelPanelIds = new Set<string>()
      if (parentId !== null) {
        for (const n of Object.values(origRecord)) {
          if (
            n.type !== 'electrical:device' &&
            n.type !== 'electrical:conduit-run' &&
            n.type !== 'electrical:transformer'
          ) {
            continue
          }
          const nLevel = resolveNodeLevelId(origRecord, n)
          if (nLevel === parentId) continue
          if (n.type === 'electrical:transformer') {
            if (typeof n.fedFromPanelId === 'string' && n.fedFromPanelId.length > 0) {
              crossLevelPanelIds.add(n.fedFromPanelId)
            }
          } else if (typeof n.panelId === 'string' && n.panelId.length > 0) {
            crossLevelPanelIds.add(n.panelId)
          }
        }
      }
      for (const [id, n] of Object.entries(origRecord)) {
        if (!CLEARABLE_ELECTRICAL_TYPES.has(n.type)) continue
        // When clearing a specific level, require an explicit level match so root/unparented
        // site-level transformers or main service panels (parentId == null) are never wiped.
        const onTargetLevel =
          parentId === null
            ? belongsToLevel(origRecord, n, parentId)
            : resolveNodeLevelId(origRecord, n) === parentId
        if (!onTargetLevel) continue
        if (n.type === 'electrical:panel' && crossLevelPanelIds.has(id)) continue
        deleteIds.push(id)
        delete workingNodes[id]
      }
    }

    const levelHeight = resolveLevelHeightM(workingNodes, parentId)
    const defaultChaseY = Math.round(Math.min(2.55, levelHeight - 0.06) * 1000) / 1000
    const plan = planNecAutoPopulate(workingNodes, {
      levelId: parentId,
      occupancy: input.occupancy,
      protectionMode: input.protectionMode ?? 'hybrid',
      racewayType: input.racewayType,
      preferredChaseY: input.preferredChaseY ?? defaultChaseY,
      includeLighting: input.includeLighting ?? true,
      includeSmokeAlarms: input.includeSmokeAlarms,
      includeWiring: input.includeWiring ?? true,
      routingStrategy: input.routingStrategy ?? 'auto',
      bonesMode: input.bonesMode ?? 'auto',
    })

    const creates: Array<{ node: AnyNode; parentId?: string }> = []
    const virtualMap: Record<string, AnyNode> = { ...nodes }
    const idRemap = new Map<string, string>()
    const nextIdxByPrefix = new Map<string, number>()

    const nextId = (prefix: string): string => {
      let idx = nextIdxByPrefix.get(prefix) ?? 1
      while (virtualMap[`${prefix}_${idx}`]) idx += 1
      nextIdxByPrefix.set(prefix, idx + 1)
      const id = `${prefix}_${idx}`
      virtualMap[id] = { id } as unknown as AnyNode
      return id
    }

    let realPanelId = plan.panelId
    if (plan.createdPanel) {
      realPanelId = nextId('elecpanel')
      idRemap.set(plan.createdPanel.id, realPanelId)
      const pNode = {
        object: 'node',
        id: realPanelId,
        type: 'electrical:panel',
        name: plan.createdPanel.name,
        parentId,
        visible: true,
        metadata: { autoPopulated: true },
        position: plan.createdPanel.position,
        rotation: plan.createdPanel.rotation,
        occupancy: plan.createdPanel.occupancy,
        voltageSystem: plan.createdPanel.voltageSystem,
        busRatingAmps: plan.createdPanel.busRatingAmps,
        mainBreakerAmps: plan.createdPanel.mainBreakerAmps,
        mainType: 'main-breaker',
        spaces: plan.createdPanel.spaces,
        nemaRating: 'NEMA-1',
        condition110_26: 2,
        solarBackfeedAmps: 0,
        showClearanceZone: true,
        coverRemoved: false,
        width: plan.createdPanel.occupancy === 'commercial' ? 0.51 : 0.38,
        depth: 0.14,
        height: plan.createdPanel.occupancy === 'commercial' ? 1.2 : 0.92,
      } as unknown as AnyNode
      creates.push({ node: pNode, parentId: parentId ?? undefined })
    }

    for (const dev of plan.devices) {
      const realDevId = nextId('elecdev')
      idRemap.set(dev.tempId, realDevId)
      const dNode = {
        object: 'node',
        id: realDevId,
        type: 'electrical:device',
        name: dev.name,
        parentId,
        visible: true,
        metadata: {
          autoPopulated: true,
          necRef: dev.necRef,
          circuitGroup: dev.circuitGroup,
          isExterior: dev.isExterior === true,
          ...(dev.bonesSourceId ? { bonesSourceId: dev.bonesSourceId } : {}),
          ...(dev.bonesDeviceId ? { bonesDeviceId: dev.bonesDeviceId } : {}),
          ...(dev.bonesServiceType ? { bonesServiceType: dev.bonesServiceType } : {}),
          ...(dev.bonesUserMoved ? { bonesUserMoved: true } : {}),
          ...(dev.mepSourceNodeId ? { mepSourceNodeId: dev.mepSourceNodeId } : {}),
          ...(typeof dev.mepHardwired === 'boolean' ? { mepHardwired: dev.mepHardwired } : {}),
          ...(dev.furnishingSourceId ? { furnishingSourceId: dev.furnishingSourceId } : {}),
          ...(dev.fixtureStyle ? { fixtureStyle: dev.fixtureStyle } : {}),
          ...(dev.loadCategory ? { loadCategory: dev.loadCategory } : {}),
        },
        position: dev.position,
        rotation: dev.rotation,
        deviceKind: dev.deviceKind,
        occupancy: dev.occupancy,
        panelId: realPanelId,
        circuitNumber: dev.circuitNumber,
        poles: dev.poles,
        breakerAmps: dev.breakerAmps,
        loadVa: dev.loadVa,
        continuous: dev.continuous,
        isMotor: dev.isMotor === true,
        gfciProtected: dev.gfciProtected,
        afciProtected: dev.afciProtected,
        boxType: dev.boxType,
        wireGauge: dev.wireGauge,
        conductorCount: dev.conductorCount,
        clampCount: 1,
        yokeCount: isZeroYokeDeviceKind(dev.deviceKind) ? 0 : 1,
      } as unknown as AnyNode
      creates.push({ node: dNode, parentId: parentId ?? undefined })
    }

    for (const run of plan.runs) {
      const realRunId = nextId('eleccond')
      const resolvedTargetId = idRemap.get(run.targetDeviceId) ?? run.targetDeviceId
      const resolvedFromId = idRemap.get(run.fromNodeId) ?? run.fromNodeId
      const rNode = {
        object: 'node',
        id: realRunId,
        type: 'electrical:conduit-run',
        name: run.name,
        parentId,
        visible: true,
        metadata: {
          autoPopulated: true,
          runKind: run.runKind,
          fromNodeId: resolvedFromId,
          avoidedObstaclesCount: run.avoidedObstaclesCount,
          routingMode: run.routingMode,
          necNotes: run.necNotes,
          ...(typeof run.preferredChaseY === 'number' ? { preferredChaseY: run.preferredChaseY } : {}),
          ...(typeof run.laneOffsetLateralM === 'number' ? { laneOffsetLateralM: run.laneOffsetLateralM } : {}),
          ...(typeof run.atticY === 'number' ? { atticY: run.atticY } : {}),
          ...(typeof run.crawlSpaceY === 'number' ? { crawlSpaceY: run.crawlSpaceY } : {}),
          ...(run.wallPlacement ? { wallPlacement: run.wallPlacement } : {}),
        },
        path: run.path,
        occupancy: run.occupancy,
        racewayType: run.racewayType,
        tradeSize: run.tradeSize,
        conductorMaterial: 'cu',
        insulationRating: '90C',
        wireGauge: run.wireGauge,
        currentCarryingCount: run.currentCarryingCount,
        totalConductorCount: run.totalConductorCount,
        ambientTempC: 30,
        rooftopExposed: false,
        inPlenum: false,
        panelId: realPanelId,
        targetDeviceId: resolvedTargetId,
        circuitNumber: run.circuitNumber,
        loadAmps: run.loadAmps,
        continuous: run.continuous,
        voltage: run.voltage,
        phases: run.phases,
      } as unknown as AnyNode
      creates.push({ node: rNode, parentId: parentId ?? undefined })
    }

    const changes: ElectricalOpChanges | undefined =
      creates.length > 0 || deleteIds.length > 0
        ? {
            ...(deleteIds.length > 0 ? { delete: deleteIds } : {}),
            ...(creates.length > 0 ? { create: creates } : {}),
          }
        : undefined

    return {
      result: {
        panelId: realPanelId,
        levelId: parentId,
        protectionMode: input.protectionMode ?? 'hybrid',
        clearedExistingCount: deleteIds.length,
        ...plan.summary,
        circuits: plan.circuitSummary,
      },
      changes,
    }
  },
} satisfies AgentOperations
