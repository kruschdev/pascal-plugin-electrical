import { describe, expect, test } from 'bun:test'
import { toElectricalPascalBom, type ElectricalPricingSummary } from '../nec/pricing'

describe('pascal-plugin-electrical BOM adapter regressions', () => {
  test('tags dedicated EVSE chargers as device:evse while excluding 14-50R EV receptacles', () => {
    const summary: ElectricalPricingSummary = {
      currency: 'USD',
      laborRatePerHourUsd: 125,
      materialMarkupPct: 0,
      materialSubtotalUsd: 674,
      laborHoursTotal: 4,
      laborSubtotalUsd: 500,
      estimatedTotalUsd: 1174,
      disclaimer: 'test',
      lineItems: [
        {
          category: 'wiring-devices',
          sku: 'ELC-EVSE-48A',
          description: '48A Level 2 EVSE Wallbox Charger',
          quantity: 1,
          unit: 'ea',
          unitPriceUsd: 599,
          extendedMaterialUsd: 599,
          laborHoursPerUnit: 3,
          extendedLaborHours: 3,
          extendedLaborUsd: 375,
        },
        {
          category: 'wiring-devices',
          sku: 'ELC-1450R-EV',
          description: 'NEMA 14-50R EV Charger Receptacle',
          quantity: 1,
          unit: 'ea',
          unitPriceUsd: 75,
          extendedMaterialUsd: 75,
          laborHoursPerUnit: 1,
          extendedLaborHours: 1,
          extendedLaborUsd: 125,
        },
      ],
    }

    const frag = toElectricalPascalBom(summary)
    expect(frag.lines[0]?.provenance.dedupeKey).toBe('device:evse')
    expect(frag.lines[0]?.classification.csiMasterFormat).toBe('26 27 19')
    expect(frag.lines[1]?.provenance.dedupeKey).toBeUndefined()

    // Normalizes baked-in materialMarkupPct back to pre-markup so mergePascalBoms never double-marks up
    const markedUpFrag = toElectricalPascalBom({
      ...summary,
      materialMarkupPct: 20,
      lineItems: [
        {
          ...summary.lineItems[0]!,
          unitPriceUsd: 120,
          extendedMaterialUsd: 120,
        },
      ],
    })
    expect(markedUpFrag.lines[0]?.cost.unitMaterialUsd).toBe(100)
    expect(markedUpFrag.lines[0]?.cost.extendedMaterialUsd).toBe(100)
  })
})
