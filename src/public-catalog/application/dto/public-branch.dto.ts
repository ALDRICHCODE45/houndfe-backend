export interface PublicBranchDto {
  id: string;
  name: string;
  slug: string;
  address: string | null;
  phone: string | null;
  /**
   * Store WhatsApp number (E.164), or null: the branch's owner-entered
   * catalog number (D32), else the bot's single number (S5).
   */
  whatsappNumber?: string | null;
}
