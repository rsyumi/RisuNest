import { writable } from 'svelte/store'

// The active layout is chosen at startup and can differ from the saved preference.
export const MobileGUI = writable(false)
