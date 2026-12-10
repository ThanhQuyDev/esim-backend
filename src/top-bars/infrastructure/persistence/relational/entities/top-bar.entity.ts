import {
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  Column,
} from 'typeorm';
import { EntityRelationalHelper } from '../../../../../utils/relational-entity-helper';

@Entity({
  name: 'top_bar',
})
export class TopBarEntity extends EntityRelationalHelper {
  @Column({
    nullable: false,
    type: String,
  })
  url: string;

  @Column({
    nullable: false,
    type: String,
  })
  buttonContent: string;

  @Column({
    nullable: false,
    type: String,
  })
  title: string;

  @Column({
    nullable: false,
    type: String,
    default: 'en',
  })
  language: string;

  @Column({
    nullable: true,
    type: String,
  })
  icon?: string | null;

  /** Off = kept in the CMS but not shown on the site (vande-0612 #024). */
  @Column({ type: Boolean, default: true })
  isActive: boolean;

  @PrimaryGeneratedColumn('uuid')
  id: string;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
