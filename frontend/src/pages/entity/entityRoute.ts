export function entityRoute(entityId: string): string {
  const id = encodeURIComponent(entityId);
  return `/entity/${id}`;
}

/** The Device Measurement form with this device or setup already picked. */
export function logMeasurementLink(entityId: string): string {
  return `/new?template=Device+Measurement&for=${encodeURIComponent(entityId)}`;
}
