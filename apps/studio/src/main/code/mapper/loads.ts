import type { WebContents } from 'electron';

type LoadGuest = Pick<WebContents, 'id' | 'isDestroyed' | 'once' | 'removeListener'>;

interface LoadOwner {
  guest: LoadGuest;
  load: string;
  retire(): void;
}

export class FrameLoads {
  private readonly owners = new Map<number, LoadOwner>();

  constructor(private readonly invalidate: (guestId: number) => void) {}

  get size(): number {
    return this.owners.size;
  }

  observe(guest: LoadGuest, load: string): void {
    if (guest.isDestroyed()) return;
    const previous = this.owners.get(guest.id);
    if (previous?.guest === guest) {
      if (previous.load !== load) {
        previous.load = load;
        this.invalidate(guest.id);
      }
      return;
    }
    if (previous !== undefined) {
      previous.guest.removeListener('destroyed', previous.retire);
    }
    const owner: LoadOwner = {
      guest,
      load,
      retire: () => {
        if (this.owners.get(guest.id) !== owner) return;
        this.owners.delete(guest.id);
        this.invalidate(guest.id);
      },
    };
    this.invalidate(guest.id);
    this.owners.set(guest.id, owner);
    guest.once('destroyed', owner.retire);
  }
}
