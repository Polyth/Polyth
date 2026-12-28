/** An Apple Watch that talks to this server itself, for the Link page. */
export interface TunnelWatchDto {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt?: number;
  /** The phone that set it up and that it goes with; a watch connected with
   *  a code has none and is removed here on its own. */
  phone?: string;
}

export interface TunnelWatchesDto {
  /** What to type on the watch: this server's public address, if it has one. */
  address: string | null;
  /** Until when the person's current code works. */
  codeExpiresAt: number | null;
  watches: TunnelWatchDto[];
}

export interface TunnelWatchCodeDto {
  code: string;
  expiresAt: number;
  address: string | null;
}
