import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import axios from "axios";
import { AlertService } from "./src/services/alertService.js";
import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Import config
import firebaseConfig from "./firebase-applet-config.json" with { type: "json" };

// 🛠️ INICIALIZAÇÃO RESILIENTE
// Tentamos usar o database ID do arquivo, mas se falhar, o motor usará o (default).
if (!admin.apps.length) {
  admin.initializeApp({
    projectId: firebaseConfig.projectId
  });
}

// 🔑 Criamos duas instâncias para teste se necessário
const adminDb = getFirestore(firebaseConfig.firestoreDatabaseId || "(default)");

console.log(`✅ [FIREBASE] Motor Admin Ativado para o projeto: ${firebaseConfig.projectId}`);

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Middleware para JSON
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // 🤖 Automação Híbrida (Resolve o erro 403 do Admin)
  app.post("/api/automation/trigger", async (req, res) => {
    try {
      const { userId, settings, clients } = req.body;

      if (!userId || !settings || !clients) {
        return res.status(400).json({ error: "Dados incompletos." });
      }

      console.log(`👤 [TRIGGER] Processando via Frontend: ${userId}`);
      
      const pending = AlertService.getPendingAlerts(clients);
      if (pending.length === 0) {
        return res.json({ status: "ok", processedIds: [] });
      }

      const processedIds: string[] = [];
      for (const client of pending) {
        try {
          const template = settings.reminderTemplate || settings.whatsappTemplate || "Olá {client}, sua moto {bike} precisa de manutenção em {date}.";
          const message = AlertService.buildReminderMessage(template, client);
          await AlertService.sendEvolutionMessage(settings, client, message);
          processedIds.push(client.id);
        } catch (err: any) {
          console.error(`❌ Erro trigger ${client.name}:`, err.message);
        }
      }

      res.json({ status: "ok", processedIds });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Proxy para Evolution API
  app.post("/api/evolution-proxy", async (req, res) => {
    const { url, apiKey, method, body } = req.body;

    if (!url || !apiKey) {
      return res.status(400).json({ error: "URL e API Key são obrigatórios." });
    }

    // Limpeza rigorosa da API Key
    const cleanApiKey = String(apiKey).trim().replace(/[\s\r\n'"]/g, '');
    
    // Normalização da URL: Se a URL enviada contiver placeholders ou espaços
    const finalUrl = String(url).trim().replace(/['"]/g, '');

    try {
      console.log(`📡 [PROXY] ${method || "GET"} -> ${finalUrl}`);
      
      const cleanHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "apikey": cleanApiKey
      };

      const response = await axios({
        url: finalUrl,
        method: method || "GET",
        headers: cleanHeaders,
        data: body,
        timeout: 60000 // Aumentado para 60s
      });

      console.log(`✅ [PROXY] Sucesso (${response.status}) para ${finalUrl}`);
      res.status(response.status).json(response.data);
    } catch (error: any) {
      const status = error.response?.status || 500;
      const responseData = error.response?.data;
      
      console.error(`❌ [PROXY] Erro (${status}) em ${finalUrl}:`, responseData || error.message);
      
      res.status(status).json({
        ...(typeof responseData === 'object' ? responseData : { message: responseData }),
        error: responseData?.error || responseData || "Connection Error",
        proxy_info: {
          url: finalUrl,
          key_received: cleanApiKey.substring(0, 4) + "****"
        }
      });
    }
  });

  app.get("/api/health", async (req, res) => {
    try {
      // Teste básico de conexão com Firestore
      const collections = await adminDb.listCollections();
      res.json({ 
        status: "ok", 
        firebase: "connected",
        collections: collections.map(c => c.id),
        projectId: firebaseConfig.projectId,
        databaseId: firebaseConfig.firestoreDatabaseId || "(default)"
      });
    } catch (err: any) {
      res.status(500).json({ 
        status: "error", 
        firebase: "disconnected", 
        error: err.message,
        projectId: firebaseConfig.projectId
      });
    }
  });

  // Configuração do Vite
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Servidor rodando em http://localhost:${PORT}`);
  });
}

process.on('uncaughtException', (err) => {
  console.error('💥 Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('💥 Unhandled Rejection at:', promise, 'reason:', reason);
});

startServer();
