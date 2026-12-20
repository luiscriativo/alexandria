package io.github.luiscriativo.alexandria

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

/**
 * A chave que cifra os segredos do Alexandria (api_hash e a sessão do Telegram) no settings.json.
 *
 * É uma chave aleatória de 32 bytes, guardada cifrada por outra chave que mora no Keystore do
 * Android (não sai do aparelho). Em aparelhos com o Keystore com defeito, a chave fica só na área
 * privada do app — o diagnóstico mostra "só ofuscado" nesse caso.
 */
object SecretKey {
    private const val TAG = "Alexandria"
    private const val ALIAS = "alexandria-master"
    private const val PREF_WRAPPED = "dataKeyWrapped"
    private const val PREF_PLAIN = "dataKeyPlain"

    class Key(val hex: String, val secure: Boolean)

    fun dataKey(context: Context): Key {
        val prefs = context.getSharedPreferences("alexandria", Context.MODE_PRIVATE)
        val wrapped = prefs.getString(PREF_WRAPPED, null)
        // Aparelho em que o Keystore nunca funcionou: continua com a chave local de sempre
        prefs.getString(PREF_PLAIN, null)?.let { if (wrapped == null) return Key(it, false) }
        // O Keystore de alguns aparelhos falha logo depois de ligar: tenta algumas vezes
        repeat(3) { attempt ->
            try {
                val master = masterKey()
                if (wrapped != null) return Key(hex(unwrap(master, wrapped)), true)
                val raw = ByteArray(32).also { SecureRandom().nextBytes(it) }
                prefs.edit().putString(PREF_WRAPPED, wrap(master, raw)).commit()
                return Key(hex(raw), true)
            } catch (t: Throwable) {
                Log.w(TAG, "Keystore indisponível (tentativa ${attempt + 1} de 3)", t)
                Thread.sleep(400)
            }
        }
        // Já havia chave guardada no Keystore e ele não respondeu agora: não cria outra (os segredos
        // ficariam ilegíveis de vez). Sem chave nesta abertura, o que for gravado fica só ofuscado
        // ("plain:") e continua legível quando o Keystore voltar.
        if (wrapped != null) return Key("", false)
        // Keystore nunca funcionou neste aparelho: chave local na área privada do app
        val plain = hex(ByteArray(32).also { SecureRandom().nextBytes(it) })
        prefs.edit().putString(PREF_PLAIN, plain).commit()
        return Key(plain, false)
    }

    private fun masterKey(): javax.crypto.SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? javax.crypto.SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun wrap(master: javax.crypto.SecretKey, raw: ByteArray): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, master)
        return Base64.encodeToString(c.iv + c.doFinal(raw), Base64.NO_WRAP)
    }

    private fun unwrap(master: javax.crypto.SecretKey, text: String): ByteArray {
        val all = Base64.decode(text, Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, master, GCMParameterSpec(128, all, 0, 12))
        return c.doFinal(all, 12, all.size - 12)
    }

    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
}
