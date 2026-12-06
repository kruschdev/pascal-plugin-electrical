import { describe, expect, it } from 'bun:test'
import { auditSceneElectrical } from '../nec/index'

describe('NEC 300.4 Doorway Clearance Audit (MEP-VIS-06)', () => {
  it('flags a horizontal electrical conduit crossing through a doorway below door head height', () => {
    const nodes: Record<string, any> = {
      lvl1: { id: 'lvl1', type: 'level', level: 0, height: 2.438, children: ['w1', 'run1'] },
      w1: {
        id: 'w1',
        type: 'wall',
        parentId: 'lvl1',
        start: [0, 0],
        end: [4, 0],
        height: 2.438,
        thickness: 0.12,
        children: ['d1'],
      },
      d1: {
        id: 'd1',
        type: 'door',
        name: 'Bedroom Entry Door',
        parentId: 'w1',
        position: [2.0, 1.016, 0],
        width: 0.914,
        height: 2.032,
      },
      run1: {
        id: 'run1',
        type: 'electrical:conduit-run',
        name: 'CKT-1 Bad Doorway Jumper',
        parentId: 'lvl1',
        path: [
          [1.0, 0.45, 0],
          [3.0, 0.45, 0],
        ],
      },
    }
    const res = auditSceneElectrical(nodes)
    expect(res.findings.some((f) => f.codeRef === 'NEC 300.4 / Doorway Clearance' && f.nodeIds.includes('run1'))).toBe(true)
  })

  it('passes when the conduit routes above the door header in the ceiling plane', () => {
    const nodes: Record<string, any> = {
      lvl1: { id: 'lvl1', type: 'level', level: 0, height: 2.438, children: ['w1', 'run1'] },
      w1: {
        id: 'w1',
        type: 'wall',
        parentId: 'lvl1',
        start: [0, 0],
        end: [4, 0],
        height: 2.438,
        thickness: 0.12,
        children: ['d1'],
      },
      d1: {
        id: 'd1',
        type: 'door',
        name: 'Bedroom Entry Door',
        parentId: 'w1',
        position: [2.0, 1.016, 0],
        width: 0.914,
        height: 2.032,
      },
      run1: {
        id: 'run1',
        type: 'electrical:conduit-run',
        name: 'CKT-1 Clean Ceiling Route',
        parentId: 'lvl1',
        path: [
          [1.0, 0.45, 0],
          [1.0, 2.36, 0],
          [3.0, 2.36, 0],
          [3.0, 0.45, 0],
        ],
      },
    }
    const res = auditSceneElectrical(nodes)
    expect(res.findings.some((f) => f.codeRef === 'NEC 300.4 / Doorway Clearance')).toBe(false)
  })
})
