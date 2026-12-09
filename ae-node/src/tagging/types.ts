export interface Product {
  id: string;
  name: string;
  category: string;
  manufacturerId: string | null;
  createdBy: string;
  isActive: boolean;
  createdAt: number;
}

export type SpaceType = 'room' | 'building' | 'park' | 'road' | 'transit' | 'city' | 'state' | 'nation' | 'custom';

export interface Space {
  id: string;
  name: string;
  type: SpaceType;
  parentId: string | null;
  entityId: string | null;
  collectionRate: number;
  isActive: boolean;
  createdAt: number;
}

export interface SupportiveTag {
  id: string;
  accountId: string;
  day: number;
  productId: string;
  minutesUsed: number;
  pointsAllocated: bigint;
  status: 'active' | 'finalized';
}

export interface AmbientTag {
  id: string;
  accountId: string;
  day: number;
  spaceId: string;
  minutesOccupied: number;
  pointsAllocated: bigint;
  status: 'active' | 'finalized';
}
