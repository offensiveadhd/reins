// The page as a WebMCP site writes it: three tools on document.modelContext, and nothing of
// Reins. Each tool says what it is with a hint. A hint is all WebMCP has: whether the person
// is asked before `bookFlight` runs is up to whichever agent calls it.

const FLIGHTS = [
  { id: 'LX318', to: 'Zurich', departs: '07:40', price: 189 },
  { id: 'LX324', to: 'Zurich', departs: '12:15', price: 142 },
  { id: 'BA712', to: 'Zurich', departs: '18:05', price: 167 },
  { id: 'AF1680', to: 'Paris', departs: '09:10', price: 121 },
  { id: 'AF1080', to: 'Paris', departs: '16:45', price: 98 },
];

const state = { shown: [...FLIGHTS], bookings: [] };
const listeners = new Set();
export const subscribe = (fn) => void listeners.add(fn);
export const getState = () => state;
const changed = () => listeners.forEach((fn) => fn(state));

export async function registerTools(modelContext) {
  await modelContext.registerTool({
    name: 'searchFlights',
    description: 'List the flights to a city, with departure time and price.',
    inputSchema: {
      type: 'object',
      properties: { to: { type: 'string', enum: ['Zurich', 'Paris'], description: 'Destination city' } },
      required: ['to'],
    },
    annotations: { readOnlyHint: true },
    execute: ({ to }) => {
      state.shown = FLIGHTS.filter((f) => f.to === to);
      changed();
      return state.shown;
    },
  });

  await modelContext.registerTool({
    name: 'sortResults',
    description: 'Sort the flights on screen.',
    inputSchema: {
      type: 'object',
      properties: { by: { type: 'string', oneOf: [{ const: 'price', title: 'Price' }, { const: 'departs', title: 'Departure' }] } },
      required: ['by'],
    },
    // No hint at all: nothing says whether this changes anything.
    execute: ({ by }) => {
      state.shown = [...state.shown].sort((a, b) => (a[by] < b[by] ? -1 : a[by] > b[by] ? 1 : 0));
      changed();
      return `Sorted by ${by}`;
    },
  });

  await modelContext.registerTool({
    name: 'bookFlight',
    description: 'Book a flight for the user and charge the card on file.',
    inputSchema: {
      type: 'object',
      properties: {
        flightId: { type: 'string', description: 'The id of the flight to book' },
        passengers: { type: 'integer', minimum: 1, maximum: 9 },
      },
      required: ['flightId', 'passengers'],
    },
    annotations: { consequentialHint: true },
    execute: ({ flightId, passengers }) => {
      const flight = FLIGHTS.find((f) => f.id === flightId);
      if (!flight) return { booked: false, reason: `There is no flight ${flightId}` };
      state.bookings.push({ ...flight, passengers, total: flight.price * passengers });
      changed();
      return { booked: true, flight: flight.id, total: flight.price * passengers };
    },
  });
}
