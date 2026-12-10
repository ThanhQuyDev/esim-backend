import type { DomesticOffer } from '../../../../domestic-offer';
import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  ManyToOne,
  JoinColumn,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { EntityRelationalHelper } from '../../../../../utils/relational-entity-helper';
import { DestinationEntity } from '../../../../../destinations/infrastructure/persistence/relational/entities/destination.entity';
import { RegionEntity } from '../../../../../regions/infrastructure/persistence/relational/entities/region.entity';

@Entity({ name: 'plan' })
export class PlanEntity extends EntityRelationalHelper {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: String })
  provider: string;

  @Column({ type: String })
  providerPlanId: string;

  @Column({ type: String })
  name: string;

  @Column({ type: String, unique: true })
  slug: string;

  @Index()
  @Column({ type: String, length: 10, nullable: true })
  countryCode: string | null;

  @Index()
  @Column({ type: Number, nullable: true })
  destinationId: number | null;

  @ManyToOne(() => DestinationEntity, {
    eager: true,
    nullable: true,
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'destinationId' })
  destination: DestinationEntity | null;

  @Index()
  @Column({ type: Number, nullable: true })
  regionId: number | null;

  @ManyToOne(() => RegionEntity, {
    eager: true,
    nullable: true,
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'regionId' })
  region: RegionEntity | null;

  @Column({ type: 'int' })
  durationDays: number;

  @Column({ type: 'int', default: 0 })
  dataMb: number;

  @Column({ type: 'decimal', precision: 14, scale: 4, default: 0 })
  costPrice: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  price: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  retailPrice: number;

  @Column({ type: String, length: 3, default: 'USD' })
  currency: string;

  @Column({ type: 'int', nullable: true })
  sms: number | null;

  @Column({ type: 'int', nullable: true })
  call: number | null;

  @Column({ type: String, default: 'data-in-total' })
  type: string;

  @Column({ type: Boolean, default: false })
  topUp: boolean;

  /** A data add-on rather than a top-up (Billion), set in the CMS (vande #019). */
  @Column({ type: Boolean, default: false })
  isAddOn: boolean;

  /** Billion: data can be bought on top — 0 no, 1 SIM, 2 eSIM, 3 both (vande #081). */
  @Column({ type: 'smallint', nullable: true })
  accelerationSupport: number | null;

  /** The name under the one naming rule (vande #020); `name` is the supplier's. */
  @Column({ type: String, nullable: true })
  standardName: string | null;

  @Column({ type: String, nullable: true })
  speed: string | null;

  @Column({ type: String, nullable: true })
  operatorName: string | null;

  @Column({ type: String, nullable: true })
  fupSpeed: string | null;

  @Column({ type: Boolean, default: false })
  isAbleMultidate: boolean;

  @Column({ type: Boolean, default: false })
  isCheapest: boolean;

  /** Units sold: completed items of paid orders, recounted hourly (#053). */
  @Column({ type: 'int', default: 0 })
  soldCount: number;

  @Column({ type: 'decimal', precision: 5, scale: 2, default: 0 })
  discount: number;

  @Column({ type: 'bigint', default: 0 })
  vndPrice: number;

  /**
   * Price in USD, for every provider. The `price` column holds VND for local
   * inventory, so this is the only field safe to read as dollars.
   */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  usdPrice: number;

  /**
   * Cost and retail price in BOTH currencies, for every supplier (#009).
   *
   * `costPrice` / `retailPrice` stay in whatever the supplier quotes, so they
   * cannot be summed or compared across suppliers; these can. They are filled
   * the moment a plan is created (API sync or Excel upload) and refreshed by the
   * hourly exchange-rate pass.
   */
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  usdCostPrice: number;

  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  usdRetailPrice: number;

  @Column({ type: 'bigint', default: 0 })
  vndCostPrice: number;

  /**
   * The same cost incl. the supplier's tax/fee, NOT rounded (vande #064) —
   * what `markCheapestPlans` compares on. `vndCostPrice` is rounded to the
   * thousand for display, and two plans a few hundred đồng apart rounded to
   * one figure, tied, and the lower id won even when it cost more. Never
   * shown to anybody; null until the exchange-rate job first fills it.
   */
  @Column({ type: 'decimal', precision: 18, scale: 4, nullable: true })
  vndCostExact?: number | null;

  @Column({ type: 'bigint', default: 0 })
  vndRetailPrice: number;

  /** eSIM Access's `activeType`; 3 cannot be refunded (vande-0411 #007). */
  @Column({ type: 'int', nullable: true })
  supplierActiveType?: number | null;

  /** Airalo's `activation_policy`, Gadget Korea's PreInstallation (vande-0411 #025). */
  @Column({ type: 'varchar', nullable: true })
  supplierActivationPolicy?: string | null;

  /**
   * Exit IP is local rather than routed via Hong Kong. Apps that geo-block
   * Hong Kong routing (TikTok, ChatGPT) work on these (#041).
   */
  @Index()
  @Column({ type: Boolean, default: false })
  isNonHkIp: boolean;

  /**
   * A fixed "activate before" moment the supplier states (Billion's
   * validityPeriod) — used when it comes before the rolling window (#047).
   */
  @Column({ type: 'timestamptz', nullable: true })
  activationValidUntil: Date | null;

  /** Exit IP location reported by the supplier — "SG", "FR/NL/UK", "HK" (#043). */
  @Column({ type: String, nullable: true })
  ipExport: string | null;

  /** The network a Vietnamese carrier rides on, "VinaPhone" (vande-0612 #019). */
  @Column({ type: String, length: 120, nullable: true })
  infrastructure: string | null;

  @Column({ type: Boolean, default: false })
  isKyc: boolean;

  @Column({ type: Boolean, default: false })
  isLocalInventory: boolean;

  /**
   * eSIM nội địa — SIM data dùng trong nước, có tab riêng ở trang chủ.
   *
   * Khác với `isLocalInventory`: cờ đó nghĩa là "hàng mình giữ, giá bằng VND",
   * và eSIM du lịch của Viettel cũng mang nó. Cờ này mới là thứ quyết định gói
   * nằm ở tab eSIM nội địa hay nằm trong Quốc gia → Việt Nam.
   */
  @Index()
  @Column({ type: Boolean, default: false })
  isDomesticEsim: boolean;

  /** Refund support set by hand; null = by the rule (doitac-1410 #080). */
  @Column({ type: Boolean, nullable: true })
  refundableOverride: boolean | null;

  @Column({ type: 'jsonb', nullable: true })
  tags: string[] | null;

  @Column({ type: String, nullable: true })
  apn: string | null;

  /**
   * How many days the customer has to activate the eSIM before it is wasted
   * (#070). Suppliers quote 30–180 days and state it per package; null means this
   * one has not told us, and the storefront then stays generic rather than
   * printing a date it cannot stand behind.
   *
   * Local stock does not use this: those eSIMs carry a printed expiry date from
   * the import file instead, read off the eSIM rows.
   */
  @Column({ type: 'int', nullable: true })
  activationValidityDays: number | null;

  /**
   * "Giờ làm mới mỗi ngày" (#063). Null where the supplier has not told us —
   * better to say nothing on the storefront than to guess at when a customer's
   * data comes back. Stored as text rather than a PG enum so adding a third
   * policy later is a code change, not a migration on a hot table.
   */
  @Column({ type: String, nullable: true })
  dailyResetPolicy: string | null;

  /** Hours east of UTC; only meaningful for a calendar-day reset. */
  @Column({ type: 'int', nullable: true })
  dailyResetUtcOffset: number | null;

  @Column({ type: Boolean, default: false })
  hotSpot: boolean;

  @Column({ type: String, nullable: true })
  hotSpotAllow: string | null;

  /** Perks of a domestic eSIM plan, from the domestic import template (#066). */
  @Column({ type: 'jsonb', nullable: true })
  domesticOffer: DomesticOffer | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastSyncedAt: Date | null;

  @Index()
  @Column({ type: Boolean, default: true })
  isActive: boolean;

  /**
   * True only while this plan is off BECAUSE its supplier was switched off
   * (#005). Switching the supplier back on reactivates exactly these rows, so a
   * plan an admin deactivated by hand stays deactivated.
   */
  @Index()
  @Column({ type: Boolean, default: false })
  disabledByProvider: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  @DeleteDateColumn()
  deletedAt: Date;
}
