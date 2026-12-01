import { calculateMarketplace, type PricingInput } from './engine';
import { maximumAdditionalDiscount, simulatePresets, simulateRanges, type ReviewedPricingFormat } from './simulation';

export type SimulationRequest = { mode: 'CUSTOM' | 'PRESETS' | 'RANGES' | 'MAXIMUM'; configuration: unknown; input: PricingInput; format?: ReviewedPricingFormat };
export type SimulationResponse =
  | { mode: 'CUSTOM'; value: ReturnType<typeof calculateMarketplace> }
  | { mode: 'PRESETS'; value: ReturnType<typeof simulatePresets> }
  | { mode: 'RANGES'; value: ReturnType<typeof simulateRanges> }
  | { mode: 'MAXIMUM'; value: ReturnType<typeof maximumAdditionalDiscount> }
  | { error: string };

// Client-only isolated arithmetic. Expensive range/maximum calculations never
// block the main browser thread or hold a database transaction open.
self.onmessage = (event: MessageEvent<SimulationRequest>) => {
  const { mode, configuration, input, format } = event.data;
  let response: SimulationResponse;
  try {
    switch (mode) {
      case 'CUSTOM': response = { mode, value: calculateMarketplace(configuration, input) }; break;
      case 'PRESETS': response = { mode, value: simulatePresets(configuration, input, [], format) }; break;
      case 'RANGES': response = { mode, value: simulateRanges(configuration, input) }; break;
      case 'MAXIMUM': response = { mode, value: maximumAdditionalDiscount(configuration, input) }; break;
      default: throw new Error('Unknown simulation mode');
    }
  } catch (error) { response = { error: error instanceof Error ? error.message : 'Simulation failed' }; }
  self.postMessage(response);
};
