import { describe, expect, test } from 'bun:test'
import { auditSceneElectrical } from '../nec/audit'
import { detectRunTradeClashes, extractRoutingWalls, extractTradeObstacles, routeElectricalRun } from '../nec/routing'

describe('In-wall perpendicular crossing clearance (small supply vs drain vs parallel)', () => {
  const mkScene = (system: string, nominalSize: string) => ({
    lvl1: { id: 'lvl1', type: 'level', level: 0, height: 2.743, elevation: 0 },
    pipe: {
      id: 'pipe',
      type: 'plumbing:pipe-run',
      name: `${system} line`,
      parentId: 'lvl1',
      system,
      nominalSize,
      path: [
        [0, 2.5, 5],
        [6, 2.5, 5],
      ],
    },
  })
  // Vertical riser crossing the pipe, staggered 0.045m in wall depth (inside a 2x6 stud bay)
  const riser: [number, number, number][] = [
    [3, 1.2, 5.045],
    [3, 2.9, 5.045],
  ]

  test('vertical cable riser may cross a 3/4" supply pipe with a 1/2" depth stagger', () => {
    const obs = extractTradeObstacles(mkScene('cold-water', '3/4"') as never, 'lvl1')
    expect(obs.some((o) => o.crossingClearanceM !== undefined)).toBe(true)
    expect(detectRunTradeClashes(riser, obs, 0.05, 0.015)).toHaveLength(0)
  })

  test('the same riser still clashes with a 3" DWV drain (no reduced crossing clearance)', () => {
    const obs = extractTradeObstacles(mkScene('dwv-drain', '3"') as never, 'lvl1')
    expect(obs.every((o) => o.crossingClearanceM === undefined)).toBe(true)
    expect(detectRunTradeClashes(riser, obs, 0.05, 0.015).length).toBeGreaterThan(0)
  })

  test('a parallel horizontal cable run alongside the supply pipe keeps full clearance', () => {
    const obs = extractTradeObstacles(mkScene('cold-water', '3/4"') as never, 'lvl1')
    const parallel: [number, number, number][] = [
      [1, 2.5, 5.045],
      [5, 2.5, 5.045],
    ]
    expect(detectRunTradeClashes(parallel, obs, 0.05, 0.015).length).toBeGreaterThan(0)
  })
})

describe('MEP-HANG-01 Electrical Routing & Under-Slab Doorway Guard', () => {
  const baseNodes: Record<string, { id: string; type: string; [k: string]: unknown }> = {
    site1: { id: 'site1', type: 'site', polygon: { points: [[0, 0], [12, 0], [12, 12], [0, 12]] } },
    lvl1: { id: 'lvl1', type: 'level', level: 0, height: 3.048, elevation: 0 },
    wNorth: { id: 'wNorth', type: 'wall', parentId: 'lvl1', start: [2, 2], end: [10, 2], height: 2.743, thickness: 0.15 },
    wEast: { id: 'wEast', type: 'wall', parentId: 'lvl1', start: [10, 2], end: [10, 10], height: 2.743, thickness: 0.15 },
    wSouth: { id: 'wSouth', type: 'wall', parentId: 'lvl1', start: [10, 10], end: [2, 10], height: 2.743, thickness: 0.15 },
    wWest: { id: 'wWest', type: 'wall', parentId: 'lvl1', start: [2, 10], end: [2, 2], height: 2.743, thickness: 0.15 },
    frontDoor: {
      id: 'frontDoor',
      type: 'door',
      name: 'Front Entry Door',
      parentId: 'wNorth',
      position: [4, 0, 0],
      width: 0.914,
      height: 2.134,
    },
  }

  test('routes ceiling luminaire to wall switch inside overhead joist cavity (>= 2.743m), never in open mid-air', () => {
    const walls = extractRoutingWalls(baseNodes, 'lvl1')
    const res = routeElectricalRun([6, 2.703, 6], [10, 1.22, 7.5], [], {
      nodes: baseNodes,
      levelId: 'lvl1',
      walls,
      racewayType: 'nm-b',
      cavities: {
        hasAttic: true,
        hasCrawlSpace: false,
        crawlSpaceWet: false,
        atticY: 2.863,
        crawlSpaceY: -0.18,
        sources: ['upper-floor-joists'],
        levelHeight: 2.743,
      },
    })
    expect(res.remainingClashes).toHaveLength(0)
    // Every horizontal open-room segment (>0.30m) must stay inside the overhead joist cavity (>= 2.743m)
    for (let i = 1; i < res.path.length; i++) {
      const a = res.path[i - 1]!
      const b = res.path[i]!
      const horiz = Math.hypot(b[0] - a[0], b[2] - a[2])
      const midY = (a[1] + b[1]) / 2
      if (horiz > 0.35) {
        expect(midY).toBeGreaterThanOrEqual(2.74)
      }
    }
  })

  test('feeds mid-room floor appliance via under-slab stub-up instead of a >1.2m ceiling drop pole', () => {
    const walls = extractRoutingWalls(baseNodes, 'lvl1')
    const res = routeElectricalRun([3.5, 1.98, 2], [6.5, 0.42, 6.5], [], {
      nodes: baseNodes,
      levelId: 'lvl1',
      walls,
      racewayType: 'nm-b',
      cavities: {
        hasAttic: true,
        hasCrawlSpace: false,
        crawlSpaceWet: false,
        atticY: 2.863,
        crawlSpaceY: -0.18,
        sources: ['upper-floor-joists'],
        levelHeight: 2.743,
      },
    })
    expect(res.remainingClashes).toHaveLength(0)
    // Must not drop >1.2m from ceiling height in open room space
    for (let i = 1; i < res.path.length; i++) {
      const a = res.path[i - 1]!
      const b = res.path[i]!
      const horiz = Math.hypot(b[0] - a[0], b[2] - a[2])
      const isCeilingDrop =
        horiz < 0.1 && Math.abs(b[1] - a[1]) > 1.2 && Math.min(a[1], b[1]) < 1.2 && Math.max(a[1], b[1]) >= 2.62
      expect(isCeilingDrop).toBe(false)
    }
  })

  test('does not flag under-slab conduit (y = -0.35m) beneath a doorway threshold as crossing the doorway', () => {
    const sceneWithUnderSlab = {
      ...baseNodes,
      panel1: {
        id: 'panel1',
        type: 'electrical:panel',
        name: 'MDP-1',
        parentId: 'lvl1',
        position: [3.5, 1.98, 2],
        ratedAmps: 200,
        voltage: '120/240V',
        phase: 'single',
        mainBreakerAmps: 200,
        spaces: 40,
      },
      condUnderSlab: {
        id: 'condUnderSlab',
        type: 'electrical:conduit-run',
        name: 'Under-Slab Kitchen Island Feed',
        parentId: 'lvl1',
        racewayType: 'pvc-80',
        wireGauge: '12',
        conductorCount: 3,
        path: [
          [3.5, 1.98, 2],
          [3.5, -0.35, 2],
          [7.5, -0.35, 2],
          [7.5, -0.35, 6.5],
          [7.5, 0.42, 6.5],
        ],
      },
    }
    const report = auditSceneElectrical(sceneWithUnderSlab as never)
    const doorwayWarnings = report.findings.filter((f) => f.codeRef === 'NEC 300.4 / Doorway Clearance')
    expect(doorwayWarnings).toHaveLength(0)

    // Negative control: the same run at y = 0.5m (above slab, below door head) must still be flagged
    const aboveSlab = structuredClone(sceneWithUnderSlab)
    ;(aboveSlab.condUnderSlab as { path: number[][] }).path = [
      [3.5, 1.98, 2],
      [3.5, 0.5, 2],
      [7.5, 0.5, 2],
      [7.5, 0.5, 6.5],
      [7.5, 0.42, 6.5],
    ]
    const aboveReport = auditSceneElectrical(aboveSlab as never)
    expect(aboveReport.findings.filter((f) => f.codeRef === 'NEC 300.4 / Doorway Clearance')).toHaveLength(1)

    // Tall-door header check (y = 2.05m < 2.134 - 0.05 = 2.084m) must also be flagged (no >= 2.0m blind spot)
    const highCut = structuredClone(sceneWithUnderSlab)
    ;(highCut.condUnderSlab as { path: number[][] }).path = [
      [3.5, 2.05, 2],
      [7.5, 2.05, 2],
    ]
    expect(
      auditSceneElectrical(highCut as never).findings.filter((f) => f.codeRef === 'NEC 300.4 / Doorway Clearance'),
    ).toHaveLength(1)

    // Diagonal segment whose AABB overlaps frontDoor at (6, 2) but passes >3m away must NOT false-positive
    const diagMiss = structuredClone(sceneWithUnderSlab)
    ;(diagMiss.condUnderSlab as { path: number[][] }).path = [
      [2.5, 0.5, 1.5],
      [9.5, 0.5, 9.5],
    ]
    expect(
      auditSceneElectrical(diagMiss as never).findings.filter((f) => f.codeRef === 'NEC 300.4 / Doorway Clearance'),
    ).toHaveLength(0)
  })

  test('wet crawlspace blocks NM-B under-floor routing per NEC 334.12(B)(4)', () => {
    const walls = extractRoutingWalls(baseNodes, 'lvl1')
    const res = routeElectricalRun([3.5, 1.98, 2], [6.5, 0.42, 6.5], [], {
      nodes: baseNodes,
      levelId: 'lvl1',
      walls,
      racewayType: 'nm-b',
      cavities: {
        hasAttic: true,
        hasCrawlSpace: true,
        crawlSpaceWet: true,
        atticY: 2.863,
        crawlSpaceY: -0.18,
        sources: ['upper-floor-joists', 'crawl-space'],
        levelHeight: 2.743,
      },
    })
    // NM-B must NEVER enter the wet crawl space (y < 0)
    expect(res.path.every((pt) => pt[1] >= 0)).toBe(true)
  })

  test('raised-heel explicit roof segment routes above ceiling (wallH + 0.02m) and beneath eave without dipping below ceiling', () => {
    const walls = extractRoutingWalls(baseNodes, 'lvl1')
    // Switch on the north eave wall (z = 2) -> ceiling light at center (6, 2.703, 6)
    const res = routeElectricalRun([6, 1.22, 2], [6, 2.703, 6], [], {
      nodes: baseNodes,
      levelId: 'lvl1',
      walls,
      racewayType: 'nm-b',
      cavities: {
        hasAttic: true,
        hasCrawlSpace: false,
        crawlSpaceWet: false,
        atticY: 2.863,
        crawlSpaceY: -0.18,
        sources: ['roof'],
        levelHeight: 2.743,
        explicitRoofSegs: [
          {
            cx: 6,
            cz: 6,
            cosR: 1,
            sinR: 0,
            halfW: 4.0,
            halfD: 4.0,
            overhangM: 0,
            eaveY: 2.893,
            slopeTan: 0.404,
            roofType: 'gable',
          },
        ],
      },
    })
    expect(res.remainingClashes).toHaveLength(0)
    const maxY = Math.max(...res.path.map((p) => p[1]))
    expect(maxY).toBeGreaterThanOrEqual(2.76)
    expect(maxY).toBeLessThanOrEqual(2.893 - 0.08)
    for (let i = 1; i < res.path.length; i++) {
      const a = res.path[i - 1]!
      const b = res.path[i]!
      if (Math.hypot(b[0] - a[0], b[2] - a[2]) > 0.35) {
        expect((a[1] + b[1]) / 2).toBeGreaterThanOrEqual(2.743)
      }
    }
  })
})
