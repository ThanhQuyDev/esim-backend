import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateEsimLookupTokenDto } from './esim-lookup.dto';

/** vande-0612 #011 — MicroEsim ICCIDs have 16 digits; the lookup took 18–22. */
describe('eSIM lookup ICCID length (vande-0612 #011)', () => {
  const errors = (iccid: string) =>
    validateSync(plainToInstance(CreateEsimLookupTokenDto, { iccid }));

  it('should accept a 16-digit MicroEsim ICCID, with spaces', () => {
    expect(errors('8986 0000 1234 5678')).toHaveLength(0);
  });

  it('should still accept 18 to 22 digits', () => {
    expect(errors('891030000007183822')).toHaveLength(0);
    expect(errors('8910300000071838225123')).toHaveLength(0);
  });

  it('should refuse fewer than 16 or more than 22 digits', () => {
    expect(errors('898600001234567')).not.toHaveLength(0);
    expect(errors('89103000000718382251234')).not.toHaveLength(0);
  });
});
