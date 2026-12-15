import type { WorkforceDevice } from '../core/workspace-staff.ts'
import { readCapabilities } from '../core/device-capabilities.ts'

export function isWorkforceDevice(value:unknown): value is WorkforceDevice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const {deviceId,name,online,orders,files,coding,capabilities} = value as Record<string,unknown>
  return typeof deviceId === 'string' && !!deviceId && typeof name === 'string' && !!name && typeof online === 'boolean'
    && [orders,files,coding].every(flag=>flag === undefined || typeof flag === 'boolean')
    // The device's latest report of executors and models, checked like the center checks a node's report.
    && (capabilities === undefined || !!readCapabilities(capabilities))
}

export function isDeviceList(value:unknown): value is WorkforceDevice[] {
  return Array.isArray(value) && value.every(isWorkforceDevice) && new Set(value.map(d=>d.deviceId)).size === value.length
}

export function deviceLabel(device:WorkforceDevice,devices:readonly WorkforceDevice[]) {
  return devices.some(other=>other.deviceId !== device.deviceId && other.name === device.name)
    ? device.name + ' · ' + device.deviceId.slice(-8) : device.name
}
