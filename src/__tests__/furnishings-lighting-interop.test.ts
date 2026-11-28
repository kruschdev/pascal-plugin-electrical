import { describe, expect, test } from 'bun:test'
import { buildDeviceCad } from '../cad/equipment'
import { auditSceneElectrical } from '../nec/audit'
import { planNecAutoPopulate } from '../nec/autopopulate'
import type { SceneNodeLike } from '../nec/index'

function buildFurnishedTestHouse(): Record<string, SceneNodeLike> {
  return {
    level_1: { id: 'level_1', type: 'level', name: 'Main Floor', level: 0, elevation: 0 },
    // 14m x 9m outer shell
    w_n: { id: 'w_n', type: 'wall', parentId: 'level_1', start: [0, 0], end: [14, 0], height: 2.75, thickness: 0.16 },
    w_s: { id: 'w_s', type: 'wall', parentId: 'level_1', start: [0, 9], end: [14, 9], height: 2.75, thickness: 0.16 },
    w_w: { id: 'w_w', type: 'wall', parentId: 'level_1', start: [0, 0], end: [0, 9], height: 2.75, thickness: 0.16 },
    w_e: { id: 'w_e', type: 'wall', parentId: 'level_1', start: [14, 0], end: [14, 9], height: 2.75, thickness: 0.16 },
    // Interior partitions: Living (left 0..7, 0..6), Hallway (0..14, 6..7.5), Small Study (7..10.5, 0..6), Garage (10.5..14, 0..6)
    w_liv_east: { id: 'w_liv_east', type: 'wall', parentId: 'level_1', start: [7, 0], end: [7, 6], height: 2.75, thickness: 0.12 },
    w_hall_n: { id: 'w_hall_n', type: 'wall', parentId: 'level_1', start: [0, 6], end: [14, 6], height: 2.75, thickness: 0.12 },
    w_study_e: { id: 'w_study_e', type: 'wall', parentId: 'level_1', start: [10.5, 0], end: [10.5, 6], height: 2.75, thickness: 0.12 },
    // Doors: Living gets 2 doors (south entry + hall door), Study gets 1 small door, Hallway connects both ends
    d_living_1: { id: 'd_living_1', type: 'door', parentId: 'w_hall_n', wallId: 'w_hall_n', position: [2.2, 0, 6], width: 0.9, height: 2.1 },
    d_living_2: { id: 'd_living_2', type: 'door', parentId: 'w_liv_east', wallId: 'w_liv_east', position: [7, 0, 3], width: 0.9, height: 2.1 },
    d_study_1: { id: 'd_study_1', type: 'door', parentId: 'w_hall_n', wallId: 'w_hall_n', position: [8.8, 0, 6], width: 0.9, height: 2.1 },
    d_front: { id: 'd_front', type: 'door', parentId: 'w_s', wallId: 'w_s', name: 'Front Door', position: [2.0, 0, 9], width: 0.95, height: 2.1 },
    // Zones
    z_living: {
      id: 'z_living',
      type: 'zone',
      parentId: 'level_1',
      name: 'Living Room',
      polygon: [[0.15, 0.15], [6.85, 0.15], [6.85, 5.85], [0.15, 5.85]],
    },
    z_study: {
      id: 'z_study',
      type: 'zone',
      parentId: 'level_1',
      name: 'Small Study',
      polygon: [[7.15, 0.15], [10.35, 0.15], [10.35, 5.85], [7.15, 5.85]],
    },
    z_garage: {
      id: 'z_garage',
      type: 'zone',
      parentId: 'level_1',
      name: 'Garage',
      polygon: [[10.65, 0.15], [13.85, 0.15], [13.85, 5.85], [10.65, 5.85]],
    },
    z_hallway: {
      id: 'z_hallway',
      type: 'zone',
      parentId: 'level_1',
      name: 'Main Hallway',
      polygon: [[0.15, 6.15], [13.85, 6.15], [13.85, 8.85], [0.15, 8.85]],
    },
    // Furnishings placed in Living Room & Small Study
    frnav_tv: {
      id: 'frnav_tv',
      type: 'furnishings:electronics',
      parentId: 'level_1',
      itemKind: 'tv-oled-wall',
      name: 'Wall-Mounted 65" 4K OLED TV',
      roomName: 'Living Room',
      position: [3.5, 1.15, 0.25],
      rotation: 0,
      wattageW: 180,
      electricalDemand: {
        required: true,
        role: 'tv-media-outlet',
        voltage: 120,
        poles: 1,
        breakerAmps: 15,
        loadVa: 180,
        recessed: true,
        mountHeightM: 1.33,
        label: 'TV Recessed Media Duplex Outlet',
      },
    },
    frnav_pc: {
      id: 'frnav_pc',
      type: 'furnishings:electronics',
      parentId: 'level_1',
      itemKind: 'desktop-pc-dual-monitor',
      name: 'Dual-27" Desktop PC Workstation',
      roomName: 'Small Study',
      position: [8.8, 0.75, 0.65],
      rotation: 0,
      wattageW: 520,
      electricalDemand: {
        required: true,
        role: 'workstation-outlet',
        voltage: 120,
        poles: 1,
        breakerAmps: 20,
        loadVa: 520,
        mountHeightM: 0.42,
        label: 'Workstation Computer Duplex Outlet',
      },
    },
  }
}

describe('Furnishings TV/Workstation Plugs, Light Fixture Variety & Auto 3-Way vs Single-Pole Switches', () => {
  test('auto-provisions behind-TV recessed media outlet, workstation duplex, room fixture styles, and 3-way vs single-pole switches', () => {
    const scene = buildFurnishedTestHouse()
    const plan = planNecAutoPopulate(scene, { levelId: 'level_1', occupancy: 'residential' })

    // 1. Behind-TV recessed duplex receptacle created automatically for frnav_tv
    const tvOutlet = plan.devices.find((d) => d.furnishingSourceId === 'frnav_tv')
    expect(tvOutlet).toBeDefined()
    expect(tvOutlet!.deviceKind).toBe('duplex')
    expect(tvOutlet!.name).toContain('TV Recessed Media Outlet')
    expect(tvOutlet!.position[1]).toBeGreaterThanOrEqual(1.05)
    expect(tvOutlet!.position[1]).toBeLessThanOrEqual(1.55)
    expect(tvOutlet!.boxType).toBe('single-gang-deep')

    // 2. 20A Workstation Duplex created automatically for frnav_pc
    const pcOutlet = plan.devices.find((d) => d.furnishingSourceId === 'frnav_pc')
    expect(pcOutlet).toBeDefined()
    expect(pcOutlet!.deviceKind).toBe('duplex')
    expect(pcOutlet!.breakerAmps).toBe(20)
    expect(pcOutlet!.name).toContain('Workstation Duplex Outlet')

    // 3. Hallway ALWAYS gets paired 3-way switches
    const hallSwitches = plan.devices.filter(
      (d) => d.name.startsWith('Main Hallway') && d.deviceKind === 'switch-3way',
    )
    expect(hallSwitches.length).toBe(2)

    // 4. Multi-entry / large Living Room gets paired 3-way switches
    const livingSwitches = plan.devices.filter(
      (d) => d.name.startsWith('Living Room') && d.deviceKind === 'switch-3way',
    )
    expect(livingSwitches.length).toBe(2)

    // 5. Small single-door Garage (< 22m^2, 0/1 doors) gets single-pole switch-1p
    const garageSwitches1p = plan.devices.filter(
      (d) => d.name.startsWith('Garage') && d.deviceKind === 'switch-1p',
    )
    expect(garageSwitches1p.length).toBe(1)

    // 6. Room-appropriate luminaire fixture styles (recessed-can in Living, shop-strip in Garage, flush-drum in Hallway)
    const livingLight = plan.devices.find((d) => d.name.startsWith('Living Room') && d.deviceKind === 'luminaire')
    const garageLight = plan.devices.find((d) => d.name.startsWith('Garage') && d.deviceKind === 'luminaire')
    const hallLight = plan.devices.find((d) => d.name.startsWith('Main Hallway') && d.deviceKind === 'luminaire')
    expect(livingLight?.fixtureStyle).toBe('recessed-can')
    expect(garageLight?.fixtureStyle).toBe('shop-strip')
    expect(hallLight?.fixtureStyle).toBe('flush-drum')

    // 7. Distinct 3D CAD builders render cleanly for each fixture style
    const canGeo = buildDeviceCad({ deviceKind: 'luminaire', fixtureStyle: 'recessed-can' })
    const stripGeo = buildDeviceCad({ deviceKind: 'luminaire', fixtureStyle: 'shop-strip' })
    const drumGeo = buildDeviceCad({ deviceKind: 'luminaire', fixtureStyle: 'flush-drum' })
    expect(canGeo.children[0]?.name).toBe('cad-fixture-can-6in-recessed')
    expect(stripGeo.children[0]?.name).toBe('cad-fixture-shop-4ft-strip')
    expect(drumGeo.children[0]?.name).toBe('cad-fixture-flush-drum')
  })

  test('passes NEC audit with 0 errors when furnishings + TV plugs + 3-way hallway/living switches are auto-populated', () => {
    const scene = buildFurnishedTestHouse()
    const plan = planNecAutoPopulate(scene, { levelId: 'level_1', occupancy: 'residential' })
    const merged: Record<string, SceneNodeLike> = { ...scene }
    if (plan.createdPanel) {
      merged[plan.createdPanel.id] = {
        ...plan.createdPanel,
        type: 'electrical:panel',
        parentId: 'level_1',
      } as unknown as SceneNodeLike
    }
    for (const d of plan.devices) {
      merged[d.tempId] = {
        ...d,
        id: d.tempId,
        type: 'electrical:device',
        parentId: 'level_1',
        metadata: {
          autoPopulated: true,
          necRef: d.necRef,
          circuitGroup: d.circuitGroup,
          ...(d.furnishingSourceId ? { furnishingSourceId: d.furnishingSourceId } : {}),
          ...(d.fixtureStyle ? { fixtureStyle: d.fixtureStyle } : {}),
        },
      } as unknown as SceneNodeLike
    }
    for (const r of plan.runs) {
      merged[r.tempId] = {
        ...r,
        id: r.tempId,
        type: 'electrical:conduit-run',
        parentId: 'level_1',
      } as unknown as SceneNodeLike
    }

    const audit = auditSceneElectrical(merged)
    expect(audit.errorCount).toBe(0)
  })

  test('coordinates real-world catalog:sku-item lighting fixtures and 240V EV chargers automatically', () => {
    const scene = buildFurnishedTestHouse()
    // Place real-world Kichler Linear Chandelier in Living Room (replaces generic ceiling drum + triggers 3-way switches!)
    scene.cat_chd = {
      id: 'cat_chd',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'KCH-52521BK',
      name: 'Kichler 38" 6-Light Matte Black Linear Dining Chandelier',
      roomName: 'Living Room',
      position: [2.8, 2.35, 3.0],
      rotation: 0,
      metadata: {
        manufacturer: 'Kichler',
        trade: 'lighting',
        recipeId: 'lighting-chandelier-linear',
      },
    } as unknown as SceneNodeLike

    // Place real-world Commercial Electric LED Under-Cabinet Bar in Living/Kitchen zone
    scene.cat_uc = {
      id: 'cat_uc',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'CE-UC24-5CCT',
      name: 'Commercial Electric 24" 5CCT LED Under-Cabinet Light Bar',
      roomName: 'Living Room',
      position: [0.4, 1.35, 2.0],
      rotation: 0,
      metadata: {
        manufacturer: 'Commercial Electric',
        trade: 'lighting',
        recipeId: 'lighting-under-cabinet-bar',
      },
    } as unknown as SceneNodeLike

    // Place real-world Tesla Wall Connector EVSE in Garage
    scene.cat_ev = {
      id: 'cat_ev',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'TSL-WC3-48A',
      name: 'Tesla Wall Connector Gen 3 48A EV Charger',
      roomName: 'Garage',
      position: [9.5, 1.25, 3.0],
      rotation: 0,
      metadata: {
        manufacturer: 'Tesla',
        trade: 'lighting',
        recipeId: 'electrical-ev-charger',
      },
    } as unknown as SceneNodeLike

    const plan = planNecAutoPopulate(scene, { levelId: 'level_1', occupancy: 'residential' })

    // 1. Kichler chandelier wired onto lighting circuit with chandelier style & SKU tag
    const chd = plan.devices.find((d) => d.furnishingSourceId === 'cat_chd')
    expect(chd).toBeDefined()
    expect(chd!.deviceKind).toBe('luminaire')
    expect(chd!.fixtureStyle).toBe('chandelier')
    expect(chd!.loadVa).toBe(120)
    expect(chd!.name).toContain('KCH-52521BK')

    // 2. Under-cabinet LED bar wired as under-cabinet-led device
    const uc = plan.devices.find((d) => d.furnishingSourceId === 'cat_uc')
    expect(uc).toBeDefined()
    expect(uc!.deviceKind).toBe('under-cabinet-led')
    expect(uc!.name).toContain('CE-UC24-5CCT')

    // 3. No redundant auto ceiling drum dropped on top of Living Room since real-world chandelier already lights it
    const genericLivingLum = plan.devices.find(
      (d) => d.name.startsWith('Living Room') && d.deviceKind === 'luminaire' && !d.furnishingSourceId,
    )
    expect(genericLivingLum).toBeUndefined()

    // 4. Living Room still receives paired 3-way switches!
    const living3Way = plan.devices.filter((d) => d.name.startsWith('Living Room') && d.deviceKind === 'switch-3way')
    expect(living3Way.length).toBeGreaterThanOrEqual(2)

    // 5. Tesla Wall Connector automatically provisions dedicated 240V 60A EVSE circuit
    const evse = plan.devices.find((d) => d.furnishingSourceId === 'cat_ev')
    expect(evse).toBeDefined()
    expect(evse!.deviceKind).toBe('evse')
    expect(evse!.breakerAmps).toBe(60)
    expect(evse!.poles).toBe(2)
    expect(evse!.loadVa).toBe(11520)
    // NEC 310.16 60°C NM-B ampacity automatically upsizes 60A continuous EVSE circuit to #4 AWG copper
    expect(evse!.wireGauge).toBe('4')
  })
})
