import { Buffer } from 'buffer'

// Load Solana and wallet modules only after their browser Buffer global is available.
Object.assign(globalThis, { Buffer })
void import('./app')
