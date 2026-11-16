from learning.arch.brain import core, hook, policy


def test_loop_and_decide():
    assert core.decide([0.5, 0.52]) == 0 and core.decide([0.5, 0.9]) == 1
    assert policy.run([[0.9]])["success"] is True
    assert policy.MAX_PICKS >= 1 and policy.MAX_LOOKS >= 0
    assert hook.make_hook({"seed": 3})["seed"] == 3
