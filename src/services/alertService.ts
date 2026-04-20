import { 
  collection, 
  addDoc, 
  updateDoc, 
  doc, 
  Firestore,
  getDocs,
  getDoc
} from 'firebase/firestore';
import { format, parseISO, isValid } from 'date-fns';
import { Client, MessageLog, Settings } from '../types';
import { ReminderEligibility } from '../utils/reminderEligibility';

export const AlertService = {
  /**
   * Filtra clientes que precisam de alerta hoje usando o helper de elegibilidade.
   */
  getPendingAlerts: (clients: Client[]) => {
    return ReminderEligibility.getPendingReminderClients(clients);
  },

  /**
   * Filtra clientes que precisam de alerta hoje (vencem hoje e estão pendentes).
   */
  getDailyPendingAlerts: (clients: Client[]) => {
    const today = new Date().toISOString().split('T')[0];
    return clients.filter(client => {
      if (!client.nextMaintenanceDate) return false;
      const clientDate = client.nextMaintenanceDate.split('T')[0];
      const isToday = clientDate === today;
      const isPending = client.notificacaoStatus !== 'concluido';
      return isToday && isPending;
    });
  },

  /**
   * Substitui as variáveis do template pelos dados reais do cliente com validação de data.
   */
  buildReminderMessage: (template: string, client: Client) => {
    const nextDate = parseISO(client.nextMaintenanceDate);
    const dateStr = isValid(nextDate) ? format(nextDate, 'dd/MM/yyyy') : 'em breve';
    
    return template
      .replace(/{client}/g, client.name)
      .replace(/{bike}/g, client.bikeModel)
      .replace(/{date}/g, dateStr);
  },

  /**
   * Gera a URL do WhatsApp com validação robusta de número (Brasil).
   */
  createWhatsAppUrl: (client: Client, message: string) => {
    const rawPhone = client.contact || (client as any).phone || (client as any).whatsapp || '';
    let phone = rawPhone.replace(/\D/g, '');
    
    if (!phone) {
      throw new Error(`Telefone não informado para o cliente ${client.name}.`);
    }

    if (phone.length === 10 || phone.length === 11) {
      phone = '55' + phone;
    } else if ((phone.length === 12 || phone.length === 13) && phone.startsWith('55')) {
      // Já está no formato internacional correto
    } else {
      throw new Error(`O número "${rawPhone}" do cliente ${client.name} está em um formato inválido. Use DDD + Número.`);
    }
    
    return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
  },

  /**
   * Envia mensagem automaticamente via Evolution API.
   * Corrigido para suportar envio direto do servidor ou via proxy do navegador.
   */
  sendEvolutionMessage: async (settings: Settings, client: Client, message: string) => {
    if (!settings.evolutionApiUrl || !settings.evolutionApiKey || !settings.evolutionInstanceName) {
      throw new Error("Configurações da Evolution API incompletas.");
    }

    const { evolutionApiUrl, evolutionApiKey, evolutionInstanceName } = settings;
    const cleanApiKey = evolutionApiKey.trim().replace(/['"]/g, '');
    const cleanUrl = evolutionApiUrl.trim().replace(/\/$/, '');
    
    // Preparar número do cliente (formato 55DDDNUMERO)
    const rawPhone = client.contact || (client as any).phone || (client as any).whatsapp || '';
    let phone = rawPhone.replace(/\D/g, '');
    if (phone.length === 10 || phone.length === 11) {
      phone = '55' + phone;
    }

    const endpoint = `${cleanUrl}/message/sendText/${evolutionInstanceName}`;

    console.log(`📡 Iniciando envio Evolution API para: ${client.name} (${phone})`);
    console.log(`🔗 Endpoint: ${endpoint}`);

    // Se estiver no Node.js (Background Process)
    if (typeof window === 'undefined') {
      try {
        const axios = (await import('axios')).default;
        const response = await axios.post(endpoint, {
          number: phone,
          text: message,
          linkPreview: true
        }, {
          headers: { 
            "Content-Type": "application/json",
            "apikey": cleanApiKey,
            "api-key": cleanApiKey,
            "ApiKey": cleanApiKey,
            "Authorization": `Bearer ${cleanApiKey}`,
            "X-Api-Key": cleanApiKey
          },
          timeout: 45000
        });
        console.log(`✅ Mensagem enviada com sucesso para ${client.name}`);
        return response.data;
      } catch (error: any) {
        const status = error.response?.status;
        const data = error.response?.data;
        console.error(`❌ Erro Evolution API (Node) [${status}]:`, data || error.message);
        throw new Error(`Falha no envio (Evolution API): ${data?.message || error.message}`);
      }
    } 
    // Se estiver no Browser (Frontend)
    else {
      const response = await fetch('/api/evolution-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: endpoint,
          apiKey: cleanApiKey,
          method: 'POST',
          body: {
            number: phone,
            text: message,
            linkPreview: true
          }
        })
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        console.error(`❌ Erro Evolution API (Browser) [${response.status}]:`, data);
        throw new Error(`Erro ao enviar: ${data.message || data.error || "Erro desconhecido"}`);
      }

      console.log(`✅ Mensagem enviada com sucesso para ${client.name}`);
      return data;
    }
  },

  /**
   * Processo automático de verificação e envio de alertas (Background)
   */
  verificarEEnviarAlertas: async (db: Firestore) => {
    console.log(`\n--- ⏱️ INICIANDO CICLO DE AUTOMAÇÃO MOToFIX [${new Date().toLocaleTimeString()}] ---`);
    
    try {
      // 1. Busca configurações globais (usa o ID 'global' do projeto)
      const settingsDoc = await getDoc(doc(db, 'settings', 'global'));
      if (!settingsDoc.exists()) {
        console.warn("⚠️ [AUTOMAÇÃO] Configurações globais ('settings/global') não encontradas no Firestore.");
        return;
      }
      
      const settings = settingsDoc.data() as Settings;
      if (!settings.automationEnabled) {
        console.log("ℹ️ [AUTOMAÇÃO] Sistema de automação desativado nas configurações.");
        return;
      }

      // 2. Busca todos os clientes
      const clientsSnap = await getDocs(collection(db, 'clients'));
      const allClients = clientsSnap.docs.map(d => ({ id: d.id, ...d.data() } as Client));
      
      // 3. Filtra quem precisa de alerta hoje (status WARNING/OVERDUE e que não enviou hoje)
      const pending = AlertService.getPendingAlerts(allClients);
      
      if (pending.length === 0) {
        console.log("✅ [AUTOMAÇÃO] Nenhum cliente pendente de lembrete no momento.");
        return;
      }

      console.log(`🔍 [AUTOMAÇÃO] Localizados ${pending.length} clientes para processamento.`);

      for (const client of pending) {
        try {
          const template = settings.reminderTemplate || settings.whatsappTemplate || "Olá {client}, sua moto {bike} precisa de manutenção em {date}.";
          const message = AlertService.buildReminderMessage(template, client);
          
          // Envio real
          await AlertService.sendEvolutionMessage(settings, client, message);
          
          // 4. Marca como enviado para evitar duplicidade no próximo ciclo
          await AlertService.updateClientReminderMetadata(db, client, new Date().toISOString());
          
          console.log(`✨ [SUCESSO] Alerta enviado e registrado: ${client.name}`);
        } catch (err: any) {
          console.error(`🔴 [ERRO] Falha ao processar cliente ${client.name}:`, err.message);
          
          // Registra falha no Firestore se o registerAutomaticReminder estiver disponível mas aqui vamos simplificar para garantir zero erros
          await updateDoc(doc(db, 'clients', client.id), {
            'automation.lastError': err.message,
            'automation.lastSendStatus': 'failed',
            'automation.lastSendAt': new Date().toISOString()
          }).catch(() => {});
        }
      }
    } catch (error) {
      console.error("💥 [AUTOMAÇÃO] Erro crítico no processo de verificação:", error);
    } finally {
      console.log(`--- ✅ FIM DO CICLO MOToFIX ---\n`);
    }
  },

  /**
   * Testa a conexão com a Evolution API buscando o status da instância.
   */
  checkEvolutionConnection: async (settings: Settings) => {
    if (!settings.evolutionApiUrl || !settings.evolutionApiKey || !settings.evolutionInstanceName) {
      throw new Error("Preencha todos os campos da API antes de testar.");
    }

    const cleanUrl = settings.evolutionApiUrl.replace(/\/$/, '');
    const endpoint = `${cleanUrl}/instance/connectionStatus/${settings.evolutionInstanceName}`;

    try {
      const response = await fetch('/api/evolution-proxy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          url: endpoint,
          apiKey: settings.evolutionApiKey,
          method: 'GET'
        })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const detailedMessage = errorData.message || errorData.error || `Erro ${response.status}`;
        
        console.error("Evolution Connection Test Error:", errorData);
        
        if (response.status === 404) {
          throw new Error(`Instância "${settings.evolutionInstanceName}" não encontrada (404). \n\nDICA: Verifique se:\n1. O nome está idêntico ao Dashboard (MotoFix != motofix);\n2. A URL termina corretamente (ex: /v1 se seu servidor exigir);\n3. A instância está conectada ao WhatsApp.`);
        }
        throw new Error(`Falha na Integração: ${detailedMessage} (${response.status})`);
      }

      const data = await response.json();
      return data; 
    } catch (error) {
      if (error instanceof TypeError && error.message === "Failed to fetch") {
        throw new Error("Não foi possível conectar ao servidor. Verifique se o IP e Porta estão corretos e se o Firewall permite conexões externas.");
      }
      throw error;
    }
  },

  /**
   * Busca o QR Code da instância para pareamento.
   */
  fetchQrCode: async (settings: Settings) => {
    if (!settings.evolutionApiUrl || !settings.evolutionApiKey || !settings.evolutionInstanceName) {
      throw new Error("Configurações incompletas.");
    }

    const cleanUrl = settings.evolutionApiUrl.replace(/\/$/, '');
    const endpoint = `${cleanUrl}/instance/connect/${settings.evolutionInstanceName}`;

    const response = await fetch('/api/evolution-proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: endpoint,
        apiKey: settings.evolutionApiKey,
        method: 'GET'
      })
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.message || "Erro ao buscar QR Code");
    }

    return await response.json();
  },

  /**
   * Registra a tentativa MANUAL de lembrete (abertura do link wa.me).
   */
  registerManualReminderAttempt: async (db: Firestore, userId: string, client: Client, message: string) => {
    const now = new Date().toISOString();
    
    try {
      const logData: MessageLog = {
        clientId: client.id,
        clientName: client.name,
        bikeModel: client.bikeModel,
        phone: client.contact,
        channel: 'whatsapp',
        status: 'opened_whatsapp',
        trigger: 'manual',
        message: message,
        createdAt: now,
        userId: userId
      };

      await addDoc(collection(db, 'message_logs'), logData);
      await AlertService.updateClientReminderMetadata(db, client, now);

      return { success: true };
    } catch (error) {
      console.error("Erro ao registrar tentativa de lembrete:", error);
      return { success: false, error };
    }
  },

  /**
   * Atualiza os campos de automação e o campo legado do cliente fazendo merge.
   */
  updateClientReminderMetadata: async (db: Firestore, client: Client, timestamp: string) => {
    const dateOnly = timestamp.split('T')[0]; 
    const currentAttempts = client.automation?.sendAttempts || 0;

    const updateData = {
      lastAlertDate: dateOnly, 
      notificacao_enviada: true,
      notificacaoStatus: 'concluido',
      automation: {
        ...client.automation, 
        lastAlertDate: dateOnly,
        lastSendAt: timestamp,
        lastSendStatus: 'sent',
        lastSendChannel: 'whatsapp',
        sendAttempts: currentAttempts + 1,
        lastError: null 
      }
    };

    await updateDoc(doc(db, 'clients', client.id), updateData);
  },

  /**
   * Registra a tentativa AUTOMÁTICA via API.
   */
  registerAutomaticReminder: async (db: Firestore, userId: string, client: Client, message: string, status: 'sent' | 'failed', error?: string) => {
    const now = new Date().toISOString();
    
    try {
      const logData: MessageLog = {
        clientId: client.id,
        clientName: client.name,
        bikeModel: client.bikeModel,
        phone: client.contact,
        channel: 'whatsapp',
        status: status,
        trigger: 'retry',
        message: message,
        createdAt: now,
        sentAt: status === 'sent' ? now : null,
        error: error || null,
        userId: userId
      };

      await addDoc(collection(db, 'message_logs'), logData);

      if (status === 'sent') {
        await AlertService.updateClientReminderMetadata(db, client, now);
      } else {
        await updateDoc(doc(db, 'clients', client.id), {
          'automation.lastError': error,
          'automation.lastSendStatus': 'failed'
        });
      }

      return { success: true };
    } catch (error) {
      console.error("Erro ao registrar automação:", error);
      return { success: false, error };
    }
  }
};
