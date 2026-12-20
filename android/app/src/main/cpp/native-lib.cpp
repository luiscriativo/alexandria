// Ponte entre o Kotlin (NodeRuntime.kt) e o Node embutido (nodejs-mobile).
//
// node::Start precisa de todos os argumentos num bloco contínuo de memória, e o que o Node
// escreve em stdout/stderr (console.log) vai para o logcat com a etiqueta "AlexandriaNode".
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "node.h"

namespace {

const char *kTag = "AlexandriaNode";
int pipeOut[2];
int pipeErr[2];

void *pump(void *arg) {
  const bool isErr = arg != nullptr;
  const int fd = isErr ? pipeErr[0] : pipeOut[0];
  char buf[2048];
  ssize_t n;
  while ((n = read(fd, buf, sizeof buf - 1)) > 0) {
    if (buf[n - 1] == '\n') --n;
    buf[n] = 0;
    __android_log_write(isErr ? ANDROID_LOG_ERROR : ANDROID_LOG_INFO, kTag, buf);
  }
  return nullptr;
}

bool redirectOutput() {
  setvbuf(stdout, nullptr, _IOLBF, 0);
  setvbuf(stderr, nullptr, _IONBF, 0);
  if (pipe(pipeOut) == -1 || pipe(pipeErr) == -1) return false;
  dup2(pipeOut[1], STDOUT_FILENO);
  dup2(pipeErr[1], STDERR_FILENO);
  pthread_t t1, t2;
  if (pthread_create(&t1, nullptr, pump, nullptr) != 0) return false;
  if (pthread_create(&t2, nullptr, pump, reinterpret_cast<void *>(1)) != 0) return false;
  pthread_detach(t1);
  pthread_detach(t2);
  return true;
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_io_github_luiscriativo_alexandria_NodeRuntime_startNodeWithArguments(JNIEnv *env, jobject /* this */, jobjectArray arguments) {
  const jsize argc = env->GetArrayLength(arguments);
  std::vector<std::string> args;
  size_t total = 0;
  for (jsize i = 0; i < argc; i++) {
    auto s = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
    const char *c = env->GetStringUTFChars(s, nullptr);
    args.emplace_back(c);
    total += args.back().size() + 1;
    env->ReleaseStringUTFChars(s, c);
    env->DeleteLocalRef(s);
  }
  // Bloco contínuo (exigência do Node) que vive enquanto o Node rodar
  char *block = static_cast<char *>(calloc(total, 1));
  std::vector<char *> argv;
  char *cur = block;
  for (auto &a : args) {
    memcpy(cur, a.c_str(), a.size());
    argv.push_back(cur);
    cur += a.size() + 1;
  }
  if (!redirectOutput()) __android_log_write(ANDROID_LOG_WARN, kTag, "Sem redirecionar a saída do Node para o logcat");
  return static_cast<jint>(node::Start(static_cast<int>(argv.size()), argv.data()));
}
