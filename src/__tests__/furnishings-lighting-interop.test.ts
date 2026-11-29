import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildDeviceCad } from '../cad/equipment'
import { auditSceneElectrical } from '../nec/audit'
import { findNextWallPlacement, planNecAutoPopulate } from '../nec/autopopulate'
import type { SceneNodeLike } from '../nec/index'
import {
  buildElectricalDeviceFloorplan,
  electricalDeviceRenderDefinition,
  type ElectricalDeviceNode,
} from '../nodes/device'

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
    expect(evse!.boxType).toBe('4-11-16-2.125')
  })

  test('E1 & E8: excludes portable cord-and-plug lamps and TV furniture nouns from auto-wiring', () => {
    const scene = buildFurnishedTestHouse()
    // E1: Portable lamps tagged under lighting trade must NOT be hardwired
    scene.cat_floor_lamp = {
      id: 'cat_floor_lamp',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'WEST-FL-01',
      name: 'Arc Brass Floor Lamp',
      roomName: 'Living Room',
      position: [1.5, 0, 1.5],
      rotation: 0,
      metadata: { trade: 'lighting', recipeId: 'lighting-floor-lamp' },
    } as unknown as SceneNodeLike
    scene.cat_table_lamp = {
      id: 'cat_table_lamp',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'CB2-TL-02',
      name: 'Ceramic Table Lamp',
      roomName: 'Small Study',
      position: [8.0, 0.75, 2.0],
      rotation: 0,
      metadata: { trade: 'lighting', recipeId: 'lighting-table-lamp' },
    } as unknown as SceneNodeLike
    scene.cat_desk_lamp = {
      id: 'cat_desk_lamp',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'ART-DL-03',
      name: 'LED Task Lamp',
      roomName: 'Small Study',
      position: [8.5, 0.75, 2.0],
      rotation: 0,
      metadata: { trade: 'lighting', recipeId: 'lighting-task-lamp' },
    } as unknown as SceneNodeLike

    // E8: Furniture nouns containing "TV" / "OLED" must NOT spawn behind-TV outlets
    scene.item_tv_stand = {
      id: 'item_tv_stand',
      type: 'item',
      parentId: 'level_1',
      visible: true,
      name: 'Mid-Century Walnut TV Stand',
      position: [5.5, 0, 0.4],
      rotation: 0,
    } as unknown as SceneNodeLike
    scene.item_tv_console = {
      id: 'item_tv_console',
      type: 'procedural-item',
      parentId: 'level_1',
      visible: true,
      name: 'OLED Media Console',
      position: [5.0, 0, 5.4],
      rotation: 0,
    } as unknown as SceneNodeLike
    // Genuine native TV item MUST still spawn a media outlet
    scene.item_real_tv = {
      id: 'item_real_tv',
      type: 'item',
      parentId: 'level_1',
      visible: true,
      name: '55" Smart TV',
      position: [9.0, 1.1, 5.5],
      rotation: 0,
    } as unknown as SceneNodeLike

    const plan = planNecAutoPopulate(scene, { levelId: 'level_1', occupancy: 'residential' })

    expect(plan.devices.find((d) => d.furnishingSourceId === 'cat_floor_lamp')).toBeUndefined()
    expect(plan.devices.find((d) => d.furnishingSourceId === 'cat_table_lamp')).toBeUndefined()
    expect(plan.devices.find((d) => d.furnishingSourceId === 'cat_desk_lamp')).toBeUndefined()
    // Living Room still gets its overhead luminaire because portable lamps do not suppress room lighting
    expect(plan.devices.some((d) => d.name.startsWith('Living Room') && d.deviceKind === 'luminaire')).toBe(true)

    expect(plan.devices.find((d) => d.furnishingSourceId === 'item_tv_stand')).toBeUndefined()
    expect(plan.devices.find((d) => d.furnishingSourceId === 'item_tv_console')).toBeUndefined()
    expect(plan.devices.find((d) => d.furnishingSourceId === 'item_real_tv')).toBeDefined()
  })

  test('E2: idempotent re-run suppresses duplicate ceiling drum for overhead chandelier, while wall sconce & under-cabinet keep overhead light', () => {
    const scene = buildFurnishedTestHouse()
    // Overhead chandelier in Living Room
    scene.cat_chd = {
      id: 'cat_chd',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'KCH-52521BK',
      name: 'Kichler Linear Chandelier',
      roomName: 'Living Room',
      position: [3.2, 2.35, 3.0],
      rotation: 0,
      metadata: { trade: 'lighting', recipeId: 'lighting-chandelier-linear' },
    } as unknown as SceneNodeLike
    // Only a wall sconce in Small Study -> Small Study MUST still receive an overhead ceiling light
    scene.cat_sconce = {
      id: 'cat_sconce',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'KCH-SC-01',
      name: 'Brass Wall Sconce',
      roomName: 'Small Study',
      position: [7.25, 1.75, 2.0],
      rotation: 0,
      metadata: { trade: 'lighting', recipeId: 'lighting-wall-sconce' },
    } as unknown as SceneNodeLike
    // Only an under-cabinet bar in Garage -> Garage MUST still receive its overhead shop strip
    scene.cat_uc_gar = {
      id: 'cat_uc_gar',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'CE-UC24-5CCT',
      name: 'LED Under-Cabinet Light Bar',
      roomName: 'Garage',
      position: [10.8, 1.35, 2.0],
      rotation: 0,
      metadata: { trade: 'lighting', recipeId: 'lighting-under-cabinet-bar' },
    } as unknown as SceneNodeLike

    const plan1 = planNecAutoPopulate(scene, { levelId: 'level_1', occupancy: 'residential' })

    // Initial run: Living Room has chandelier only; Small Study & Garage still get overhead luminaires
    expect(
      plan1.devices.filter((d) => d.name.startsWith('Living Room') && d.deviceKind === 'luminaire' && !d.furnishingSourceId)
        .length,
    ).toBe(0)
    expect(
      plan1.devices.filter((d) => d.name.startsWith('Small Study') && d.deviceKind === 'luminaire' && !d.furnishingSourceId)
        .length,
    ).toBe(1)
    expect(
      plan1.devices.filter((d) => d.name.startsWith('Garage') && d.deviceKind === 'luminaire' && !d.furnishingSourceId)
        .length,
    ).toBe(1)

    // Re-run with plan1 devices materialized in scene: Living Room must STILL NOT spawn a duplicate generic luminaire
    const rerunScene: Record<string, SceneNodeLike> = { ...scene }
    if (plan1.createdPanel) {
      rerunScene[plan1.createdPanel.id] = {
        ...plan1.createdPanel,
        type: 'electrical:panel',
        parentId: 'level_1',
      } as unknown as SceneNodeLike
    }
    for (const d of plan1.devices) {
      rerunScene[d.tempId] = {
        ...d,
        id: d.tempId,
        type: 'electrical:device',
        parentId: 'level_1',
        metadata: {
          ...(d.furnishingSourceId ? { furnishingSourceId: d.furnishingSourceId } : {}),
          ...(d.fixtureStyle ? { fixtureStyle: d.fixtureStyle } : {}),
        },
      } as unknown as SceneNodeLike
    }

    const plan2 = planNecAutoPopulate(rerunScene, { levelId: 'level_1', occupancy: 'residential' })
    const dupLivingCeiling = plan2.devices.filter(
      (d) => d.name.startsWith('Living Room') && d.deviceKind === 'luminaire',
    )
    expect(dupLivingCeiling.length).toBe(0)
  })

  test('E3, E9 & E12: CPH50 plug-in 50A GFCI vs 60A hardwired #4 AWG + 4-11-16-2.125, 208V load scaling, expanded SKUs, and existingDevices dedupe', () => {
    // Part A: CPH50 NEMA 14-50 plug-in EVSE -> 50A, GFCI required, #6 AWG, 4-11-16-2.125 box
    const scenePlug = buildFurnishedTestHouse()
    scenePlug.cat_cph50 = {
      id: 'cat_cph50',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'CHG-CPH50-NEMA1450',
      name: 'ChargePoint Home Flex CPH50 NEMA 14-50 Plug-In EV Charger',
      roomName: 'Garage',
      position: [13.7, 1.25, 2.5],
      rotation: 0,
      metadata: { recipeId: 'electrical-ev-charger' },
    } as unknown as SceneNodeLike
    // Expanded catalog lighting fallback (bath-bar & troffer) + metadata.wattageW
    scenePlug.cat_bath_bar = {
      id: 'cat_bath_bar',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'KCH-BB-24',
      name: 'Chrome 24" Bath Bar',
      roomName: 'Small Study',
      position: [7.25, 1.85, 4.0],
      rotation: 0,
      metadata: { wattageW: 48 },
    } as unknown as SceneNodeLike
    // Expanded EVSE fallback regex (Rivian)
    scenePlug.cat_rivian = {
      id: 'cat_rivian',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'RIV-WC-48',
      name: 'Rivian Wall Charger 48A Hardwired',
      roomName: 'Garage',
      position: [13.7, 1.25, 5.2],
      rotation: 0,
    } as unknown as SceneNodeLike

    const planPlug = planNecAutoPopulate(scenePlug, { levelId: 'level_1', occupancy: 'residential' })
    const cph50 = planPlug.devices.find((d) => d.furnishingSourceId === 'cat_cph50')
    expect(cph50).toBeDefined()
    expect(cph50!.breakerAmps).toBe(50)
    expect(cph50!.requiresGfci).toBe(true)
    expect(cph50!.gfciProtected).toBe(true)
    expect(cph50!.wireGauge).toBe('6')
    expect(cph50!.boxType).toBe('4-11-16-2.125')
    expect(cph50!.loadVa).toBe(9600)

    const rivian = planPlug.devices.find((d) => d.furnishingSourceId === 'cat_rivian')
    expect(rivian).toBeDefined()
    expect(rivian!.breakerAmps).toBe(60)
    expect(rivian!.requiresGfci).toBe(false)
    expect(rivian!.wireGauge).toBe('4')
    expect(rivian!.boxType).toBe('4-11-16-2.125')
    expect(rivian!.loadVa).toBe(11520)

    const bathBar = planPlug.devices.find((d) => d.furnishingSourceId === 'cat_bath_bar')
    expect(bathBar).toBeDefined()
    expect(bathBar!.fixtureStyle).toBe('wall-sconce')
    expect(bathBar!.loadVa).toBe(48)

    // Part B: 208V 3-phase panel scales EVSE loadVa to 48 * 208 = 9984 VA (60A) / 40 * 208 = 8320 VA (50A)
    const scene208 = buildFurnishedTestHouse()
    scene208.panel_208 = {
      id: 'panel_208',
      type: 'electrical:panel',
      parentId: 'level_1',
      name: 'MDP-208',
      position: [13.85, 1.52, 0.8],
      rotation: -Math.PI / 2,
      occupancy: 'commercial',
      voltageSystem: '120/208V-3P',
      busRatingAmps: 225,
      mainBreakerAmps: 200,
      spaces: 42,
    } as unknown as SceneNodeLike
    scene208.cat_ev_208 = {
      id: 'cat_ev_208',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'TSL-WC3-48A',
      name: 'Tesla Wall Connector 48A Hardwired',
      roomName: 'Garage',
      position: [13.7, 1.25, 3.0],
      rotation: 0,
      metadata: { recipeId: 'electrical-ev-charger' },
    } as unknown as SceneNodeLike
    const plan208 = planNecAutoPopulate(scene208, { levelId: 'level_1', occupancy: 'commercial' })
    const ev208 = plan208.devices.find((d) => d.furnishingSourceId === 'cat_ev_208')
    expect(ev208).toBeDefined()
    expect(ev208!.loadVa).toBe(48 * 208)
    expect(ev208!.breakerAmps).toBe(60)
    // Commercial 75°C THHN in EMT rates #6 AWG Cu at 65A (NEC 310.16); residential NM-B 60°C uses #4 AWG (tested above)
    expect(ev208!.wireGauge).toBe('6')
    expect(ev208!.boxType).toBe('4-11-16-2.125')

    // Part C (E9): existing EVSE & existing receptacle in existingDevices prevent duplicate EVSE/receptacle emission
    const sceneDup = buildFurnishedTestHouse()
    sceneDup.existing_evse = {
      id: 'existing_evse',
      type: 'electrical:device',
      parentId: 'level_1',
      deviceKind: 'evse',
      name: 'Existing Garage EVSE',
      position: [13.9, 1.25, 3.0],
      rotation: -Math.PI / 2,
      breakerAmps: 50,
      poles: 2,
      loadVa: 9600,
    } as unknown as SceneNodeLike
    sceneDup.cat_ev_dup = {
      id: 'cat_ev_dup',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'CHG-CPH50',
      name: 'ChargePoint CPH50 EV Charger',
      roomName: 'Garage',
      position: [13.7, 1.25, 3.0],
      rotation: 0,
      metadata: { recipeId: 'electrical-ev-charger' },
    } as unknown as SceneNodeLike
    sceneDup.existing_tv_recept = {
      id: 'existing_tv_recept',
      type: 'electrical:device',
      parentId: 'level_1',
      deviceKind: 'duplex',
      name: 'Existing TV Outlet',
      position: [3.5, 1.33, 0.088],
      rotation: 0,
      breakerAmps: 15,
      poles: 1,
      loadVa: 180,
    } as unknown as SceneNodeLike

    const planDup = planNecAutoPopulate(sceneDup, { levelId: 'level_1', occupancy: 'residential' })
    expect(planDup.devices.find((d) => d.furnishingSourceId === 'cat_ev_dup')).toBeUndefined()
    expect(planDup.devices.find((d) => d.furnishingSourceId === 'frnav_tv')).toBeUndefined()
  })

  test('E4 & E5: center-room desk emits floor-box, recessed TV avoids windows, and wet/outdoor TVs get GFCI / weatherproof-gfci', () => {
    const scene = buildFurnishedTestHouse()
    // E4: Center-room desk > 1.8m from all walls in Living Room (6.7m x 5.7m -> center at x=3.5, z=3.0 is >= 2.85m from walls)
    scene.frnav_center_desk = {
      id: 'frnav_center_desk',
      type: 'furnishings:electronics',
      parentId: 'level_1',
      itemKind: 'desktop-pc-dual-monitor',
      name: 'Center-Room Executive Desk PC',
      roomName: 'Living Room',
      position: [3.5, 0.75, 3.0],
      rotation: 0,
      wattageW: 480,
      electricalDemand: {
        required: true,
        role: 'workstation-outlet',
        breakerAmps: 20,
        loadVa: 480,
      },
    } as unknown as SceneNodeLike

    // E4: Window on north wall right behind frnav_tv (x = 3.5, sill 0.9m, head 2.1m)
    scene.win_tv = {
      id: 'win_tv',
      type: 'window',
      parentId: 'w_n',
      wallId: 'w_n',
      position: [3.5, 0.9, 0],
      width: 1.0,
      height: 1.2,
    } as unknown as SceneNodeLike

    // E5: Wet-zone TV in Garage -> requiresGfci = true
    scene.frnav_gar_tv = {
      id: 'frnav_gar_tv',
      type: 'furnishings:electronics',
      parentId: 'level_1',
      itemKind: 'tv-oled-wall',
      name: 'Garage Workshop TV',
      roomName: 'Garage',
      position: [12.0, 1.35, 0.25],
      rotation: 0,
      wattageW: 180,
    } as unknown as SceneNodeLike

    // E5: Outdoor Patio zone + Outdoor Patio TV -> weatherproof-gfci, requiresGfci=true, requiresAfci=false, isExterior=true
    scene.z_patio = {
      id: 'z_patio',
      type: 'zone',
      parentId: 'level_1',
      name: 'Back Patio',
      category: 'patio',
      polygon: [[4.0, 9.15], [10.0, 9.15], [10.0, 12.0], [4.0, 12.0]],
    } as unknown as SceneNodeLike
    scene.frnav_patio_tv = {
      id: 'frnav_patio_tv',
      type: 'furnishings:electronics',
      parentId: 'level_1',
      itemKind: 'tv-oled-wall',
      name: 'Outdoor Patio Weatherproof TV',
      roomName: 'Back Patio',
      position: [7.0, 1.35, 9.35],
      rotation: 0,
      wattageW: 180,
    } as unknown as SceneNodeLike

    const plan = planNecAutoPopulate(scene, { levelId: 'level_1', occupancy: 'residential' })

    // Center-room desk -> floor-box at y = 0
    const floorBox = plan.devices.find((d) => d.furnishingSourceId === 'frnav_center_desk')
    expect(floorBox).toBeDefined()
    expect(floorBox!.deviceKind).toBe('floor-box')
    expect(floorBox!.position[0]).toBeCloseTo(3.5, 2)
    expect(floorBox!.position[1]).toBe(0)
    expect(floorBox!.position[2]).toBeCloseTo(3.0, 2)

    // Recessed TV avoided the window span [3.0..4.0] on w_n
    const tvOutlet = plan.devices.find((d) => d.furnishingSourceId === 'frnav_tv')
    expect(tvOutlet).toBeDefined()
    expect(Math.abs(tvOutlet!.position[0] - 3.5)).toBeGreaterThan(0.5)

    // Garage wet-zone TV gets GFCI protection
    const garTv = plan.devices.find((d) => d.furnishingSourceId === 'frnav_gar_tv')
    expect(garTv).toBeDefined()
    expect(garTv!.requiresGfci).toBe(true)
    expect(garTv!.gfciProtected).toBe(true)

    // Outdoor Patio TV gets weatherproof-gfci, GFCI on, AFCI off, isExterior true
    const patioTv = plan.devices.find((d) => d.furnishingSourceId === 'frnav_patio_tv')
    expect(patioTv).toBeDefined()
    expect(patioTv!.deviceKind).toBe('weatherproof-gfci')
    expect(patioTv!.requiresGfci).toBe(true)
    expect(patioTv!.gfciProtected).toBe(true)
    expect(patioTv!.requiresAfci).toBe(false)
    expect(patioTv!.isExterior).toBe(true)
  })

  test('E6, E7, E10, E11 & E13: wall-sconce CAD, ceiling-fan clearance, reach-in closet door, canonical geometryKey, switch-3way tick, commercial defaults & selfMepIds', () => {
    // E6: wall-sconce maps to vertical wall-pack CAD (not horizontal ceiling drum)
    const sconceCad = buildDeviceCad({ deviceKind: 'luminaire', fixtureStyle: 'wall-sconce' })
    expect(sconceCad.children[0]?.name).toBe('cad-fixture-wall-pack')

    // E11: geometryKey canonicalizes fixtureStyle only for luminaires
    const baseDev = electricalDeviceRenderDefinition.defaults() as ElectricalDeviceNode
    const keySconce = electricalDeviceRenderDefinition.geometryKey!({
      ...baseDev,
      deviceKind: 'luminaire',
      metadata: { fixtureStyle: 'wall-sconce' },
    })
    const keyWallPack = electricalDeviceRenderDefinition.geometryKey!({
      ...baseDev,
      deviceKind: 'luminaire',
      metadata: { fixtureStyle: 'wall-pack' },
    })
    const keyChandelier = electricalDeviceRenderDefinition.geometryKey!({
      ...baseDev,
      deviceKind: 'luminaire',
      metadata: { fixtureStyle: 'chandelier' },
    })
    const keyDefaultLum = electricalDeviceRenderDefinition.geometryKey!({
      ...baseDev,
      deviceKind: 'luminaire',
      metadata: {},
    })
    const keyDuplexA = electricalDeviceRenderDefinition.geometryKey!({
      ...baseDev,
      deviceKind: 'duplex',
      metadata: { fixtureStyle: 'recessed-can' },
    })
    const keyDuplexB = electricalDeviceRenderDefinition.geometryKey!({
      ...baseDev,
      deviceKind: 'duplex',
      metadata: {},
    })
    expect(keySconce).toBe(keyWallPack)
    expect(keyChandelier).toBe(keyDefaultLum)
    expect(keyDuplexA).toBe(keyDuplexB)

    // E13: switch-3way floorplan has distinctive perpendicular 3-way tick mark (3 primitives vs 2 on switch-1p)
    const fp1p = buildElectricalDeviceFloorplan(
      { ...baseDev, id: 'elecdev_sw1', deviceKind: 'switch-1p', position: [1, 1.22, 1], rotation: 0 },
      {} as never,
    )
    const fp3w = buildElectricalDeviceFloorplan(
      { ...baseDev, id: 'elecdev_sw3', deviceKind: 'switch-3way', position: [1, 1.22, 1], rotation: 0 },
      {} as never,
    )
    expect(fp1p.kind).toBe('group')
    expect(fp3w.kind).toBe('group')
    if (fp1p.kind === 'group' && fp3w.kind === 'group') {
      expect(fp1p.children.length).toBe(2)
      expect(fp3w.children.length).toBe(3)
    }

    // E7: findNextWallPlacement keeps smoke-co >= 0.95m horizontally away from an existing ceiling-fan
    const fanScene = buildFurnishedTestHouse()
    fanScene.fan_living = {
      id: 'fan_living',
      type: 'electrical:device',
      parentId: 'level_1',
      deviceKind: 'ceiling-fan',
      name: 'Living Room Ceiling Fan',
      position: [3.5, 2.59, 3.0],
      rotation: 0,
    } as unknown as SceneNodeLike
    const smokeSpot = findNextWallPlacement(fanScene, 'level_1', {
      deviceKind: 'smoke-co',
      preferredZoneId: 'z_living',
    })
    expect(Math.hypot(smokeSpot.position[0] - 3.5, smokeSpot.position[2] - 3.0)).toBeGreaterThanOrEqual(0.95)

    // E10: Small Study with 1 hallway door + 1 reach-in closet door MUST stay single-pole (switch-1p), not 3-way
    const closetScene = buildFurnishedTestHouse()
    // Remove the Living<->Study interior door so Study has strictly 1 entry door (d_study_1) + 1 reach-in closet door (d_closet)
    delete closetScene.d_living_2
    closetScene.w_closet_s = {
      id: 'w_closet_s',
      type: 'wall',
      parentId: 'level_1',
      start: [7.0, 1.2],
      end: [10.5, 1.2],
      height: 2.75,
      thickness: 0.12,
    } as unknown as SceneNodeLike
    closetScene.d_closet = {
      id: 'd_closet',
      type: 'door',
      parentId: 'w_closet_s',
      wallId: 'w_closet_s',
      name: 'Closet Door',
      position: [8.5, 0, 1.2],
      width: 0.9,
      height: 2.1,
    } as unknown as SceneNodeLike
    closetScene.z_closet = {
      id: 'z_closet',
      type: 'zone',
      parentId: 'level_1',
      name: 'Reach-In Closet',
      category: 'closet',
      polygon: [[7.15, 0.15], [10.35, 0.15], [10.35, 1.05], [7.15, 1.05]],
    } as unknown as SceneNodeLike
    closetScene.z_study = {
      id: 'z_study',
      type: 'zone',
      parentId: 'level_1',
      name: 'Small Study',
      polygon: [[7.15, 1.35], [10.35, 1.35], [10.35, 5.85], [7.15, 5.85]],
    } as unknown as SceneNodeLike
    const closetPlan = planNecAutoPopulate(closetScene, { levelId: 'level_1', occupancy: 'residential' })
    const studySwitches1p = closetPlan.devices.filter(
      (d) => d.name.startsWith('Small Study') && d.deviceKind === 'switch-1p',
    )
    const studySwitches3w = closetPlan.devices.filter(
      (d) => d.name.startsWith('Small Study') && d.deviceKind === 'switch-3way',
    )
    expect(studySwitches1p.length).toBe(1)
    expect(studySwitches3w.length).toBe(0)

    // E13: Commercial Step 1c receptacles use 20A / #12 / 4-sq-2.125 and under-cabinet-led is continuous
    const commScene = buildFurnishedTestHouse()
    commScene.cat_uc_comm = {
      id: 'cat_uc_comm',
      type: 'catalog:sku-item',
      parentId: 'level_1',
      visible: true,
      sku: 'CE-UC24-5CCT',
      name: 'LED Under-Cabinet Light Bar',
      roomName: 'Living Room',
      position: [0.4, 1.35, 2.0],
      rotation: 0,
      metadata: { trade: 'lighting', recipeId: 'lighting-under-cabinet-bar' },
    } as unknown as SceneNodeLike
    const commPlan = planNecAutoPopulate(commScene, { levelId: 'level_1', occupancy: 'commercial' })
    const commTv = commPlan.devices.find((d) => d.furnishingSourceId === 'frnav_tv')
    expect(commTv).toBeDefined()
    expect(commTv!.breakerAmps).toBe(20)
    expect(commTv!.wireGauge).toBe('12')
    expect(commTv!.boxType).toBe('4-sq-2.125')
    const commUc = commPlan.devices.find((d) => d.furnishingSourceId === 'cat_uc_comm')
    expect(commUc).toBeDefined()
    expect(commUc!.deviceKind).toBe('under-cabinet-led')
    expect(commUc!.continuous).toBe(true)

    // E13: electrical-panel autoRouteAll includes furnishingSourceId in selfMepIds
    const panelSrc = readFileSync(resolve(import.meta.dir, '../ui/electrical-panel.tsx'), 'utf8')
    expect(panelSrc).toContain('endMeta?.furnishingSourceId')
  })
})
