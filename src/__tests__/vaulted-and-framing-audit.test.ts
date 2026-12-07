import { describe, expect, it } from 'bun:test'
import {
  type FramingMemberObstacle,
  type VaultedCeilingVolumeSpec,
  pathClearOfVaultedCeilings,
} from '@kruschdev/pascal-mep-kernel'
import { auditSceneElectrical } from '../nec/audit'
import { projectCeilingYForVaultedRoom, routeElectricalRun } from '../nec/routing'

const SAMPLE_VAULT: VaultedCeilingVolumeSpec = {
  ceilingId: 'vault-great-room',
  levelId: 'lvl-1',
  roomName: 'Great Room',
  spanAxis: 'x',
  runAxis: 'z',
  spanMin: 0,
  spanMax: 6,
  runMin: 0,
  runMax: 8,
  polygon: [
    [0, 0],
    [6, 0],
    [6, 8],
    [0, 8],
  ],
  baseWallHeightM: 2.7,
  plateHeightM: 2.7,
  interiorSpringlineM: 2.7,
  peakHeightM: 4.2,
  collarTieTopY: 4.2,
  flatStripWidthM: 0,
  ridgeCenterCoord: 3.0,
}

describe('Vaulted ceiling luminaire projection & attic exclusion', () => {
  it('projects ceiling luminaire and smoke alarm Y onto sloped vaulted soffit', () => {
    const flatLightY = 2.66
    expect(projectCeilingYForVaultedRoom(-1.5, 4.0, flatLightY, [SAMPLE_VAULT], 0.04)).toBe(flatLightY)

    const ridgeLightY = projectCeilingYForVaultedRoom(3.0, 4.0, flatLightY, [SAMPLE_VAULT], 0.04)
    const ridgeSmokeY = projectCeilingYForVaultedRoom(3.0, 4.0, 2.67, [SAMPLE_VAULT], 0.03)
    expect(ridgeLightY).toBeGreaterThan(flatLightY + 1.0)
    expect(ridgeLightY).toBeCloseTo(4.16, 2)
    expect(ridgeSmokeY).toBeCloseTo(4.17, 2)

    const midSlopeLightY = projectCeilingYForVaultedRoom(1.5, 4.0, flatLightY, [SAMPLE_VAULT], 0.04)
    expect(midSlopeLightY).toBeGreaterThan(flatLightY)
    expect(midSlopeLightY).toBeLessThan(ridgeLightY)
  })

  it('rejects Euclidean/flat attic pulls that cut across open vaulted airspace', () => {
    const chordAcrossVault: Array<[number, number, number]> = [
      [0.4, 2.82, 4.0],
      [5.6, 2.82, 4.0],
    ]
    expect(pathClearOfVaultedCeilings(chordAcrossVault, [SAMPLE_VAULT], 0.015)).toBe(false)

    const nodes = {
      'lvl-1': { id: 'lvl-1', type: 'level', elevation: 0, height: 2.7 },
      wN: { id: 'wN', type: 'wall', parentId: 'lvl-1', start: [0, 0] as const, end: [6, 0] as const, height: 2.7, thickness: 0.14 },
      wS: { id: 'wS', type: 'wall', parentId: 'lvl-1', start: [0, 8] as const, end: [6, 8] as const, height: 2.7, thickness: 0.14 },
      wW: { id: 'wW', type: 'wall', parentId: 'lvl-1', start: [0, 0] as const, end: [0, 8] as const, height: 2.7, thickness: 0.14 },
      wE: { id: 'wE', type: 'wall', parentId: 'lvl-1', start: [6, 0] as const, end: [6, 8] as const, height: 2.7, thickness: 0.14 },
      roof1: { id: 'roof1', type: 'roof', parentId: 'lvl-1', roofType: 'gable', position: [3, 2.7, 4] as const, width: 6, depth: 8, pitch: 6 },
      vault1: {
        id: 'vault1',
        type: 'ceiling',
        parentId: 'lvl-1',
        polygon: [[0, 0], [6, 0], [6, 8], [0, 8]] as const,
        metadata: {
          vaulted: true,
          spanAxis: 'x',
          spanMin: 0,
          spanMax: 6,
          runMin: 0,
          runMax: 8,
          interiorSpringlineM: 2.7,
          peakHeightM: 4.2,
          ridgeCenterCoord: 3.0,
        },
      },
    }

    const routed = routeElectricalRun([0.07, 1.2, 4.0], [5.93, 1.2, 4.0], [], {
      nodes,
      levelId: 'lvl-1',
      racewayType: 'nm-b',
      cavities: {
        hasAttic: true,
        hasCrawlSpace: false,
        crawlSpaceWet: false,
        atticY: 2.82,
        crawlSpaceY: -0.18,
        sources: ['roof'],
        levelHeight: 2.7,
        vaultedCeilings: [SAMPLE_VAULT],
      },
    })

    expect(pathClearOfVaultedCeilings(routed.path, [SAMPLE_VAULT], 0.015)).toBe(true)
  })
})

describe('auditSceneElectrical structural framing clash checks', () => {
  const baseNodes = {
    'lvl-1': {
      id: 'lvl-1',
      type: 'level',
      name: 'Level 1',
      elevation: 0,
    },
    'run-1': {
      id: 'run-1',
      type: 'electrical:conduit-run',
      name: 'Ckt-1 Homerun',
      parentId: 'lvl-1',
      conduitTradeSize: '3/4',
      path: [
        [0.0, 1.2, 1.0] as const,
        [3.0, 1.2, 1.0] as const,
      ],
    },
  }

  it('exempts perpendicular small-OD conduit boring through standard wall stud', () => {
    const stud: FramingMemberObstacle = {
      id: 'stud-101',
      kind: 'stud',
      geomKind: 'segment',
      label: '2x4 Stud',
      levelId: 'lvl-1',
      start: [1.5, 0.0, 1.0],
      end: [1.5, 2.7, 1.0],
      widthM: 0.038,
      depthM: 0.089,
    }

    const report = auditSceneElectrical(baseNodes, { framingObstacles: [stud] })
    const framingErrors = report.findings.filter((f) => f.nodeIds?.includes('stud-101'))
    expect(framingErrors).toHaveLength(0)
  })

  it('flags conduit penetrating uncuttable LVL beam or truss as an error and bypasses cache', () => {
    const uncuttableMembers: FramingMemberObstacle[] = [
      {
        id: 'beam-lvl-1',
        kind: 'beam',
        role: 'lvl-beam',
        geomKind: 'segment',
        label: '3.5x11.875 LVL Beam',
        levelId: 'lvl-1',
        start: [1.5, 1.2, 0.0],
        end: [1.5, 1.2, 3.0],
        widthM: 0.089,
        depthM: 0.302,
      },
      {
        id: 'truss-1',
        kind: 'truss',
        geomKind: 'segment',
        label: 'Roof Truss Web',
        levelId: 'lvl-1',
        start: [2.2, 0.8, 1.0],
        end: [2.2, 1.8, 1.0],
        widthM: 0.038,
        depthM: 0.089,
      },
    ]

    // Prime WeakMap cache without framingObstacles
    const blind = auditSceneElectrical(baseNodes)
    expect(blind.findings.some((f) => f.nodeIds?.includes('beam-lvl-1'))).toBe(false)

    // Same nodes ref WITH framingObstacles must bypass cache
    const report = auditSceneElectrical(baseNodes, { framingObstacles: uncuttableMembers })
    const beamClash = report.findings.find((f) => f.nodeIds?.includes('beam-lvl-1'))
    const trussClash = report.findings.find((f) => f.nodeIds?.includes('truss-1'))

    expect(beamClash).toBeDefined()
    expect(beamClash?.severity).toBe('error')
    expect(beamClash?.nodeIds).toEqual(['run-1', 'beam-lvl-1'])

    expect(trussClash).toBeDefined()
    expect(trussClash?.severity).toBe('error')
    expect(trussClash?.nodeIds).toEqual(['run-1', 'truss-1'])
  })

  it('guards Object.prototype keys in conduitTradeSize and resolves nested levelId', () => {
    const nestedNodes = {
      'lvl-1': { id: 'lvl-1', type: 'level', name: 'Level 1', elevation: 0 },
      'grp-1': { id: 'grp-1', type: 'group', parentId: 'lvl-1' },
      'run-proto': {
        id: 'run-proto',
        type: 'electrical:conduit-run',
        name: 'Proto Trade Size Run',
        parentId: 'grp-1',
        conduitTradeSize: 'constructor',
        path: [
          [0.0, 1.2, 1.0] as const,
          [3.0, 1.2, 1.0] as const,
        ],
      },
    }
    const beam: FramingMemberObstacle = {
      id: 'beam-proto-1',
      kind: 'beam',
      role: 'lvl-beam',
      geomKind: 'segment',
      levelId: 'lvl-1',
      start: [1.5, 1.2, 0.0],
      end: [1.5, 1.2, 3.0],
      widthM: 0.089,
      depthM: 0.302,
    }
    const report = auditSceneElectrical(nestedNodes, { framingObstacles: [beam] })
    const clash = report.findings.find((f) => f.nodeIds?.includes('beam-proto-1'))
    expect(clash).toBeDefined()
    expect(clash?.severity).toBe('error')
  })
})
