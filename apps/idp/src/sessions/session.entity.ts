import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from '../users/user.entity.js';

@Entity('session')
export class Session {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'text', unique: true })
  tokenHash: string;

  @Column({ type: 'text' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @CreateDateColumn({ type: 'datetime' })
  createdAt: Date;

  /**
   * Last authenticated use; the idle timeout slides on it. The insert default
   * keeps rows created before this column existed — and a synchronised table
   * rebuild — from landing with no value at all.
   */
  @Column({ type: 'datetime', default: () => 'CURRENT_TIMESTAMP' })
  lastSeenAt: Date;

  @Column({ type: 'datetime' })
  expiresAt: Date;
}
