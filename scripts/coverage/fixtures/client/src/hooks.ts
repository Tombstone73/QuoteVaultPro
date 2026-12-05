export function useItem(id: string) {
  return apiRequest('GET', `/api/items/${id}`);
}
